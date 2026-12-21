import { type Policy, CurrentPolicy } from "alchemy/CapabilityGraph"
import { resolveCallbackSchedule, nextCallbackRun, type CallbackRecurrence } from "alchemy/Callback"
import { Effect, Layer, Option } from "effect"
import type { Json } from "forkscript/effect"
import { CheckpointStore, type CheckpointStoreService } from "../checkpoint.js"
import {
  CheckpointConflict, CheckpointNotFound, SandboxConfigurationError, type SandboxError,
  SessionStoreError, WakeSchedulerError,
} from "../errors.js"
import { claimTiming } from "../lease.js"
import type { Sandbox } from "../sandbox.js"
import type { CheckpointId, CheckpointRecord, CheckpointWithBytes, RunOutcome, SandboxName, SessionId } from "../schema.js"
import { type SavedSession, SessionStorage, type SessionStorageService } from "../session.js"
import { type Wake, WakeScheduler, type WakeSchedulerService } from "../scheduler.js"

function makeStore(): CheckpointStoreService {
  const rows = new Map<CheckpointId, CheckpointWithBytes>()
  const read = (sandbox: SandboxName, id: CheckpointId) => {
    const row = rows.get(id)
    return row?.record.sandbox === sandbox ? row : undefined
  }
  const missing = (checkpointId: CheckpointId) => Effect.fail(new CheckpointNotFound({ checkpointId }))
  const conflict = (record: CheckpointRecord, expectedVersion: number) => Effect.fail(new CheckpointConflict({
    checkpointId: record.id, expectedVersion, actualVersion: record.version, status: record.status, actualStatus: record.status,
  }))
  // Each conditional write is a single synchronous step. Neither bytes nor
  // mutable nested JSON references ever escape the store.
  const insert = (record: CheckpointRecord, bytes: Uint8Array) => {
    const existing = rows.get(record.id)
    if (existing) return conflict(existing.record, 0)
    const row = { record, bytes }
    rows.set(record.id, structuredClone(row))
    return Effect.succeed(structuredClone(row))
  }
  return {
    create: (data, bytes) => Effect.suspend(() =>
      Effect.map(insert({ ...data, status: "suspended", version: 0 }, bytes), (row) => row.record)),
    get: (sandbox, id) => Effect.sync(() => Option.fromUndefinedOr(structuredClone(read(sandbox, id)))),
    exportBytes: (sandbox, id) => Effect.suspend(() => {
      const row = read(sandbox, id)
      return row ? Effect.succeed(structuredClone(row)) : missing(id)
    }),
    claimForResume: (sandbox, id, expectedVersion, input, options) => Effect.gen(function* () {
      const { now, leaseMs } = yield* claimTiming(options)
      const row = read(sandbox, id)
      if (!row) return yield* missing(id)
      const { record } = row
      const expired = record.status === "running" && record.leaseUntil !== undefined && record.leaseUntil <= now
      if ((record.status !== "suspended" && !expired) || record.version !== expectedVersion) {
        return yield* conflict(record, expectedVersion)
      }
      const claimed: CheckpointWithBytes = {
        bytes: row.bytes, record: {
          ...record, version: expectedVersion + 1, status: "running", leaseUntil: now + leaseMs,
          ...(input === undefined ? {} : { input: structuredClone(input) }),
        },
      }
      rows.set(id, claimed)
      return structuredClone(claimed)
    }),
    createForkChild: (sandbox, parentId, child) => Effect.suspend<CheckpointWithBytes, CheckpointNotFound | CheckpointConflict, never>(() => {
      const parent = read(sandbox, parentId)
      if (!parent) return missing(parentId)
      if (parent.record.status === "aborted") return conflict(parent.record, 0)
      const { rootId, effect, payload, limits, location } = parent.record
      return insert({
        ...child, sandbox, rootId, parentId, effect, limits, status: "running", version: 0,
        ...(location ? { location } : {}), ...(payload === undefined ? {} : { payload }),
      }, parent.bytes)
    }),
    complete: (sandbox, id, version, outcome) => Effect.suspend<void, CheckpointNotFound | CheckpointConflict, never>(() => {
      const row = read(sandbox, id)
      if (!row) return missing(id)
      if (row.record.status !== "running" || row.record.version !== version) return conflict(row.record, version)
      const status = outcome._tag === "Failed" ? "failed" : outcome._tag === "Aborted" ? "aborted" : "completed"
      const { leaseUntil, ...record } = row.record
      rows.set(id, { bytes: row.bytes, record: {
        ...record, version: version + 1, status, outcome: structuredClone(outcome),
      } })
      return Effect.void
    }),
    listTree: (sandbox, rootId) => Effect.sync(() => Array.from(rows.values())
      .filter(({ record }) => record.sandbox === sandbox && record.rootId === rootId)
      .map(({ record }) => structuredClone(record))),
  }
}

export const MemoryCheckpointStore: {
  readonly make: () => CheckpointStoreService
  readonly layer: Layer.Layer<CheckpointStore>
} = { make: makeStore, layer: Layer.sync(CheckpointStore, makeStore) }

export interface FakeScheduler extends WakeSchedulerService {
  readonly advance: (millis: number) => Effect.Effect<ReadonlyArray<Wake>, WakeSchedulerError>
  readonly trigger: (id: CheckpointId) => Effect.Effect<Wake, WakeSchedulerError>
}

function makeFake(now = 0): FakeScheduler {
  interface Job { scheduledAt: number; progress: number; recurrence?: CallbackRecurrence }
  const jobs = new Map<CheckpointId, Job>()
  const failure = (checkpointId: CheckpointId, operation: string) => (cause: unknown) =>
    new WakeSchedulerError({ checkpointId, operation, cause })
  const trigger = (id: CheckpointId) => Effect.gen(function* () {
    const job = jobs.get(id)
    if (!job) return yield* failure(id, "trigger")("not scheduled")
    if (job.recurrence) {
      job.scheduledAt = yield* nextCallbackRun(id, job.recurrence, job.scheduledAt, now)
        .pipe(Effect.mapError(failure(id, "repeat")))
    } else jobs.delete(id)
    return { checkpointId: id, expectedVersion: job.progress }
  })
  return {
    schedule: (id, timing, progress) => Effect.gen(function* () {
      const { at, recurrence } = yield* resolveCallbackSchedule(id, { ...timing, progress, payload: null }, now)
        .pipe(Effect.mapError(failure(id, "schedule")))
      if ((jobs.get(id)?.progress ?? -1) <= progress) jobs.set(id, { scheduledAt: at, progress, recurrence })
    }),
    cancel: (id) => Effect.sync(() => { jobs.delete(id) }),
    getStatus: (id) => Effect.sync(() => {
      const job = jobs.get(id)
      return job && { scheduledAt: job.scheduledAt, progress: job.progress }
    }),
    trigger,
    advance: (millis) => Effect.suspend(() => {
      if (!Number.isSafeInteger(millis) || millis < 0) return Effect.die(new RangeError("Invalid clock advance"))
      now += millis
      const due = [...jobs].filter(([, job]) => job.scheduledAt <= now).sort((a, b) => a[1].scheduledAt - b[1].scheduledAt)
      return Effect.forEach(due, ([id]) => trigger(id))
    }),
  }
}

export const FakeWakeScheduler: {
  readonly make: (now?: number) => FakeScheduler
  readonly layer: Layer.Layer<WakeScheduler>
} = { make: makeFake, layer: Layer.sync(WakeScheduler, makeFake) }

function makeSessions(): SessionStorageService {
  const sessions = new Map<string, SavedSession>()
  const blobs = new Map<string, Uint8Array>()
  const key = (sandbox: SandboxName, id: SessionId, blob?: string) => JSON.stringify([sandbox, id, blob])
  return {
    load: (sandbox, id) => Effect.sync(() => Option.fromUndefinedOr(structuredClone(sessions.get(key(sandbox, id))))),
    save: (sandbox, id, previous, next) => Effect.suspend(() => {
      const at = key(sandbox, id)
      if (sessions.get(at)?.runId !== previous) {
        return Effect.fail(new SessionStoreError({ sessionId: id, operation: "save", cause: "stale turn" }))
      }
      sessions.set(at, structuredClone(next))
      return Effect.void
    }),
    put: (sandbox, id, bytes) => Effect.sync(() => {
      const blob = crypto.randomUUID()
      blobs.set(key(sandbox, id, blob), new Uint8Array(bytes))
      return blob
    }),
    get: (sandbox, id, blob) => Effect.suspend(() => {
      const bytes = blobs.get(key(sandbox, id, blob))
      return bytes ? Effect.succeed(new Uint8Array(bytes))
        : Effect.fail(new SessionStoreError({ sessionId: id, operation: "get", cause: "missing blob" }))
    }),
  }
}
export const MemorySessionStorage: {
  readonly make: () => SessionStorageService
  readonly layer: Layer.Layer<SessionStorage>
} = { make: makeSessions, layer: Layer.sync(SessionStorage, makeSessions) }

export function withCapabilityPolicy(policy: Policy): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> {
  return Effect.provideService(CurrentPolicy, policy)
}

/** Supply a sandbox with matching continuation key, build and Buffer availability,
 * and local replacements for all host capabilities. No production stores are used. */
export function replayCheckpointLocally<R>(
  sandbox: Sandbox<R>, checkpoint: CheckpointWithBytes, value?: Json,
): Effect.Effect<RunOutcome, SandboxError, Exclude<Exclude<R, CheckpointStore>, WakeScheduler>> {
  return Effect.suspend(() => {
    if (checkpoint.record.sandbox !== sandbox.name) {
      return Effect.fail(new SandboxConfigurationError({ detail: "replay sandbox mismatch" }))
    }
    const store = makeStore()
    const { status, version, outcome, leaseUntil, ...record } = checkpoint.record
    return store.create(record, checkpoint.bytes).pipe(
      Effect.andThen(sandbox.resume(record.id, value)),
      Effect.provideService(CheckpointStore, store),
      Effect.provideService(WakeScheduler, makeFake()),
    )
  })
}
