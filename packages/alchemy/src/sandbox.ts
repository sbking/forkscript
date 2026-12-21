import * as Graph from "alchemy/CapabilityGraph"
import { Clock, Effect, Equal, Exit, Redacted, Schema as S } from "effect"
import { ForkScript, type Json, type Runtime } from "forkscript/effect"
import { type Branch, branchFor, checkPolicy, currentPolicy, governed, newBranch, referSandbox } from "./capability.js"
import { defaultClaimLeaseMs } from "./lease.js"
import { guestDiagnostic } from "./diagnostic.js"
import { CheckpointStore } from "./checkpoint.js"
import { SandboxConfigurationError, type SandboxError, SandboxExecutionError } from "./errors.js"
import { type Capture, type CaptureSlot, CurrentCapture, operations, prelude, preludeLines } from "./operations.js"
import { WakeScheduler, type Wake } from "./scheduler.js"
import {
  CheckpointId, type CheckpointOutcome, type CheckpointTreeNode, type CheckpointWithBytes, Limits,
  RootId, type RunOutcome, SandboxName, type SessionId,
} from "./schema.js"
import { type AlchemySession, makeSession } from "./session.js"
import { mintWebhookToken, verifyWebhookToken, type WebhookKey } from "./webhook.js"

export interface SandboxOptions<G extends Runtime.Globals = {}, F extends Runtime.Globals = {}, E = never, R = never> {
  readonly continuationKey: string | Uint8Array | Effect.Effect<Redacted.Redacted<string>, E, R>
  readonly init?: Effect.Effect<{ readonly globals?: G; readonly fx?: F }, E, R>
  readonly strictPolicy?: boolean
  readonly limits?: Runtime.Limits
  /** Must cover the longest expected execution between claim and completion. */
  readonly claimLeaseMs?: number
  readonly webhook?: {
    readonly key: WebhookKey
    readonly baseUrl: string
    readonly allowFork?: boolean
    readonly maxTtlMs?: number
  }
}
export interface RunOptions {
  readonly input?: Json
  /** May tighten the sandbox's budgets, never raise them. */
  readonly limits?: Runtime.Limits
}
type Action<A, R> = Effect.Effect<A, SandboxError, CheckpointStore | WakeScheduler | R>

export interface Sandbox<R = never> {
  readonly name: SandboxName
  readonly run: (code: string, options?: RunOptions) => Action<RunOutcome, R>
  readonly resume: (id: CheckpointId, value?: Json, expectedVersion?: number) => Action<RunOutcome, R>
  readonly wake: (wake: Wake) => Action<RunOutcome, R>
  readonly fork: (id: CheckpointId, value?: Json, options?: { readonly label?: string }) => Action<RunOutcome, R>
  readonly fail: (id: CheckpointId, error: Json | Error) => Action<RunOutcome, R>
  /** Runs guest finally blocks, skipping catch. Clean up critical host resources separately. */
  readonly abort: (id: CheckpointId, reason?: Json) => Action<void, R>
  readonly tree: (root: RootId) => Effect.Effect<ReadonlyArray<CheckpointTreeNode>, SandboxError, CheckpointStore>
  readonly exportCheckpoint: (id: CheckpointId) => Effect.Effect<CheckpointWithBytes, SandboxError, CheckpointStore>
  readonly webhook: (token: string, value?: Json) => Action<RunOutcome, R>
  readonly session: (id: SessionId) => AlchemySession<R>
  readonly refer: Effect.Effect<void>
}

function budgets(base: Runtime.Limits, requested?: Runtime.Limits): Runtime.Limits {
  if (!requested) return base
  const result = { ...base }
  for (const key of ["maxLiveObjects", "maxValueDepth", "maxOutputBytes", "timeoutMs"] as const) {
    const value = requested[key]
    if (value !== undefined) result[key] = Math.min(value, base[key] ?? (key === "maxValueDepth" ? 32 : value))
  }
  return Equal.equals(result, base) ? base : result
}

type Shot =
  | { readonly kind: "resume"; readonly value?: Json; readonly expectedVersion: number }
  | { readonly kind: "fork"; readonly value?: Json; readonly label?: string }
  | { readonly kind: "fail"; readonly value: Json | Error }
  | { readonly kind: "abort"; readonly value?: Json }

function make<const G extends Runtime.Globals = {}, const F extends Runtime.Globals = {}, E = never, R = never>(
  name: string, options: SandboxOptions<G, F, E, R>,
): Effect.Effect<Sandbox<Runtime.Services<G> | Runtime.Services<F>>, E | SandboxConfigurationError, R> {
  type Services = Runtime.Services<G> | Runtime.Services<F>
  return Effect.gen(function* () {
    const invalid = (detail: string) => new SandboxConfigurationError({ detail })
    const sandbox = yield* S.decodeUnknownEffect(SandboxName)(name).pipe(Effect.mapError(() => invalid("empty name")))
    const strict = options.strictPolicy ?? false
    const policy = yield* currentPolicy
    const authorize = checkPolicy(sandbox, strict, policy)
    const init = options.init
    const hosts = init && (yield* (policy ? Effect.provideService(init, Graph.CurrentPolicy, policy) : init))
    const key = Effect.isEffect(options.continuationKey)
      ? Redacted.value(yield* options.continuationKey)
      : options.continuationKey
    if (!key?.length) return yield* invalid("continuationKey is required")
    const leaseMs = options.claimLeaseMs ?? defaultClaimLeaseMs
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) return yield* invalid("invalid claimLeaseMs")
    const maxTtlMs = options.webhook?.maxTtlMs
    if (maxTtlMs !== undefined && (!Number.isSafeInteger(maxTtlMs) || maxTtlMs <= 0)) {
      return yield* invalid("invalid webhook maxTtlMs")
    }
    const base = { ...options.limits }
    if (!S.is(Limits)(base)) return yield* invalid("invalid limits")
    const executionError = (cause: unknown) => new SandboxExecutionError({ sandbox, cause })
    const build = (limits: Runtime.Limits) => Effect.try({
      try: (): Runtime.Runtime<Services> => ForkScript.make<G, F & typeof operations>({
        continuationKey: key, limits, globals: hosts?.globals && (() => hosts.globals!),
        fx: () => Object.assign({}, hosts?.fx, operations),
      }),
      catch: executionError,
    })
    // Cache only this sandbox's default runtime. Request-specific limits must
    // never become defaults, and no VM entropy is requested during plan/init.
    const runtime = yield* Effect.cached(build(base))
    const runtimeFor = (limits: Runtime.Limits) => limits === base ? runtime : build(limits)

    const persist = (capture: Capture, branch: Branch, limits: Runtime.Limits, parent?: CheckpointWithBytes) =>
      Effect.gen(function* () {
        const id = CheckpointId.make(crypto.randomUUID())
        const rootId = parent?.record.rootId ?? RootId.make(id)
        const { effect, payload, timing, webhook, bytes } = capture
        let webhookUrl: string | undefined
        if (webhook) {
          if (!options.webhook) return yield* invalid("webhook key and base URL required")
          if (webhook.mode === "fork" && options.webhook.allowFork !== true) return yield* invalid("fork webhooks disabled")
          const now = yield* Clock.currentTimeMillis
          const ttl = webhook.ttlMs ?? maxTtlMs
          const exp = webhook.exp ?? (ttl === undefined ? undefined : now + ttl)
          if (exp !== undefined && (!Number.isSafeInteger(exp) || exp <= now ||
              (maxTtlMs !== undefined && exp - now > maxTtlMs))) return yield* invalid("invalid webhook expiry")
          const token = yield* mintWebhookToken(options.webhook.key, {
            mode: webhook.mode, checkpointId: id, sandbox, ...(exp === undefined ? {} : { exp }),
          })
          webhookUrl = `${options.webhook.baseUrl.replace(/\/$/, "")}/webhooks/${token}`
        }
        const store = yield* CheckpointStore
        const nextRecord = {
          id, rootId, sandbox, branchId: branch.branchId, limits, effect, createdAt: yield* Clock.currentTimeMillis,
          ...(capture.location ? { location: capture.location } : {}),
          ...(parent ? { parentId: parent.record.id } : {}),
          ...(timing ? { timing } : {}), ...(payload === undefined ? {} : { payload }),
        }
        if (timing && store.createScheduled) {
          yield* store.createScheduled({ ...nextRecord, timing }, bytes)
        } else {
          const record = yield* store.create(nextRecord, bytes)
          if (timing) yield* (yield* WakeScheduler).schedule(id, timing, record.version)
        }
        return {
          _tag: "Suspended" as const, checkpointId: id, rootId, effect,
          ...(payload === undefined ? {} : { payload }), ...(webhookUrl ? { webhookUrl } : {}),
        }
      })

    const execute = (
      branch: Branch, limits: Runtime.Limits,
      run: (vm: Runtime.Runtime<Services>) => Effect.Effect<Runtime.Result, unknown, Services>,
      parent?: CheckpointWithBytes,
    ): Action<RunOutcome, Services> => Effect.gen(function* () {
      const slot: CaptureSlot = {}
      const vm = yield* runtimeFor(limits)
      const result = yield* governed(sandbox, branch, run(vm).pipe(
        Effect.provideService(CurrentCapture, slot), Effect.mapError(executionError),
      ))
      if (!result.ok) return { _tag: "Failed" as const, error: guestDiagnostic(result.error, preludeLines) }
      if (slot.captured) return yield* persist(slot.captured, branch, limits, parent)
      return { _tag: "Completed" as const, value: result.value, ...(result.valueTruncated ? { truncated: true } : {}) }
    })

    const shot = (id: CheckpointId, action: Shot): Action<CheckpointOutcome, Services> =>
      Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
        yield* restore(authorize)
        const store = yield* CheckpointStore
        const now = yield* Clock.currentTimeMillis
        const input = action.value instanceof Error ? action.value.message : action.value
        const claim = (version: number) => store.claimForResume(sandbox, id, version, input, { now, leaseMs })
        const expected = action.kind === "resume" ? action.expectedVersion : 0
        const claimed = action.kind === "fork"
          ? yield* store.createForkChild(sandbox, id, {
              id: CheckpointId.make(crypto.randomUUID()), branchId: newBranch().branchId, createdAt: now,
              ...(action.label === undefined ? {} : { label: action.label }), ...(input === undefined ? {} : { input }),
            })
          : yield* claim(expected).pipe(Effect.catchTag("CheckpointConflict", (error) =>
              // A redelivered wake carries the version from before the crashed claim.
              // Retry once at the observed version. The store still checks the lease atomically.
              error.actualStatus === "running" && error.actualVersion > expected
                ? claim(error.actualVersion) : Effect.fail(error)))
        const { record, bytes } = claimed
        const branch = branchFor(record.branchId)
        const limits = budgets(base, record.limits)
        const resume = Effect.gen(function* () {
          if (action.kind === "abort") {
            const vm = yield* runtimeFor(limits)
            yield* governed(sandbox, branch, vm.abortContinuation(bytes, action.value).pipe(Effect.mapError(executionError)))
            return { _tag: "Aborted" as const, ...(action.value === undefined ? {} : { reason: action.value }) }
          }
          return yield* execute(branch, limits, (vm) => action.kind === "fail"
            ? vm.throwContinuation(bytes, action.value)
            : vm.resumeContinuation(bytes, action.value), claimed)
        })
        return yield* restore(resume).pipe(Effect.onExit((exit) => Effect.gen(function* () {
          const outcome: CheckpointOutcome = Exit.isSuccess(exit)
            ? exit.value
            : { _tag: "Failed", error: { kind: "ExecutionFailure", message: "Continuation did not finish" } }
          // Webhook URLs are bearer credentials. Return them only to the initiating caller.
          const stored = outcome._tag === "Suspended" && outcome.webhookUrl
            ? { _tag: outcome._tag, checkpointId: outcome.checkpointId, rootId: outcome.rootId, effect: outcome.effect,
                ...(outcome.payload === undefined ? {} : { payload: outcome.payload }) }
            : outcome
          yield* store.complete(sandbox, record.id, record.version, stored)
          if (action.kind !== "fork" && record.timing) yield* (yield* WakeScheduler).cancel(id)
        })))
      }))
    const continueWith = (id: CheckpointId, action: Exclude<Shot, { kind: "abort" }>): Action<RunOutcome, Services> =>
      shot(id, action).pipe(Effect.map((result) => {
        if (result._tag === "Aborted") throw new Error("Unexpected abort result")
        return result
      }))
    const resume = (id: CheckpointId, value?: Json, expectedVersion = 0) =>
      continueWith(id, { kind: "resume", value, expectedVersion })
    const fork = (id: CheckpointId, value?: Json, options?: { readonly label?: string }) =>
      continueWith(id, { kind: "fork", value, label: options?.label })

    const api: Sandbox<Services> = {
      name: sandbox, refer: referSandbox(name),
      run: (code, request) => Effect.gen(function* () {
        yield* authorize
        const limits = budgets(base, request?.limits)
        if (!S.is(Limits)(limits)) return yield* invalid("invalid limits")
        const branch = newBranch()
        return yield* execute(branch, limits, (vm) => vm.execute(prelude + code, {
          runId: branch.branchId, bindings: { input: request?.input ?? null },
        }))
      }),
      resume, fork,
      wake: ({ checkpointId, expectedVersion }) => resume(checkpointId, undefined, expectedVersion),
      fail: (id, value) => continueWith(id, { kind: "fail", value }),
      abort: (id, value) => Effect.asVoid(shot(id, { kind: "abort", value })),
      tree: (root) => Effect.gen(function* () {
        const records = [...yield* (yield* CheckpointStore).listTree(sandbox, root)]
          .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        const children = new Map<CheckpointId, CheckpointId[]>()
        for (const { parentId, id } of records) {
          if (!parentId) continue
          const ids = children.get(parentId) ?? []
          ids.push(id)
          children.set(parentId, ids)
        }
        return records.map((record) => ({ ...record, children: children.get(record.id) ?? [] }))
      }),
      exportCheckpoint: (id) => Effect.flatMap(CheckpointStore, (store) => store.exportBytes(sandbox, id)),
      webhook: (token, value) => Effect.gen(function* () {
        if (!options.webhook) return yield* invalid("webhooks disabled")
        const claims = yield* verifyWebhookToken(options.webhook.key, token, sandbox)
        if (claims.mode === "fork" && options.webhook.allowFork !== true) return yield* invalid("fork webhooks disabled")
        return yield* (claims.mode === "fork" ? fork : resume)(claims.checkpointId, value)
      }),
      session: (id) => makeSession(sandbox, id, runtime, authorize),
    }
    return api
  }).pipe(Graph.framed("Sandbox", name))
}

export const Sandbox: { readonly make: typeof make } = { make }
