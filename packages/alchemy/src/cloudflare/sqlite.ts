import { Effect, Option, Schema as S } from "effect"
import { claimTiming } from "../lease.js"
import type { R2CheckpointBlobStore } from "./r2.js"
import type { CheckpointStoreService, NewCheckpoint } from "../checkpoint.js"
import { CheckpointConflict, CheckpointNotFound } from "../errors.js"
import { CheckpointId, CheckpointRecord, type SandboxName } from "../schema.js"
import type { SessionStorageService } from "../session.js"
import { checkpointError, type Runtime, sessionOperation } from "./storage.js"

type Row = Record<string, unknown>
type Statement = readonly [sql: string, ...params: (string | number | ArrayBuffer | null)[]]
/** Multiple statements must run in one atomic batch, in order. */
export type Sql = (...statements: Statement[]) => Effect.Effect<Row[][], unknown>

const table = "forkscript_checkpoints"
const columns = `sandbox, id, root_id, parent_id, branch_id, effect, payload_json, input_json,
  label, status, version, outcome_json, created_at, location_json, limits_json, timing_json, lease_until`

export const checkpointSchema: Statement[] = [
  [`CREATE TABLE IF NOT EXISTS ${table} (
    sandbox TEXT NOT NULL, id TEXT NOT NULL, root_id TEXT NOT NULL, parent_id TEXT,
    branch_id TEXT NOT NULL, effect TEXT NOT NULL, payload_json TEXT, input_json TEXT, label TEXT,
    status TEXT NOT NULL, version INTEGER NOT NULL, outcome_json TEXT, created_at INTEGER NOT NULL,
    location_json TEXT, limits_json TEXT NOT NULL, timing_json TEXT,
    lease_until INTEGER, bytes BLOB, bytes_id TEXT, blob_key TEXT, PRIMARY KEY (sandbox, id),
    CHECK ((bytes IS NULL) <> (bytes_id IS NULL))
  )`],
  [`CREATE INDEX IF NOT EXISTS forkscript_tree ON ${table} (sandbox, root_id, created_at)`],
]

export const sessionSchema: Statement[] = [
  [`CREATE TABLE IF NOT EXISTS forkscript_sessions (
    sandbox TEXT NOT NULL, id TEXT NOT NULL, run_id TEXT NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY (sandbox, id)
  )`],
  [`CREATE TABLE IF NOT EXISTS forkscript_blobs (
    sandbox TEXT NOT NULL, id TEXT NOT NULL, key TEXT NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY (sandbox, id, key)
  )`],
]

function blob(value: unknown) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (value instanceof Uint8Array || (Array.isArray(value) &&
    value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255))) return new Uint8Array(value)
  throw new Error("Invalid SQLite blob")
}

const decode = S.decodeUnknownSync(CheckpointRecord)
const json = (value: unknown) => value === undefined ? null : JSON.stringify(value)
const optional = (key: string, value: unknown) => value === null ? {} : { [key]: JSON.parse(S.decodeUnknownSync(S.String)(value)) }

function record(row: Row) {
  return decode({
    sandbox: row.sandbox, id: row.id, rootId: row.root_id, branchId: row.branch_id, effect: row.effect,
    status: row.status, version: row.version, createdAt: row.created_at,
    ...(row.lease_until === null ? {} : { leaseUntil: row.lease_until }),
    ...(row.parent_id === null ? {} : { parentId: row.parent_id }),
    ...(row.label === null ? {} : { label: row.label }),
    ...optional("limits", row.limits_json), ...optional("payload", row.payload_json),
    ...optional("input", row.input_json), ...optional("outcome", row.outcome_json),
    ...optional("location", row.location_json), ...optional("timing", row.timing_json),
  })
}

// A fork of a fork still points straight at the original immutable bytes.
// Nested suspensions own fresh bytes, independent of their lineage parent.
function read(sandbox: SandboxName, id: CheckpointId): Statement {
  return [`SELECT ${columns}, blob_key, bytes_id, COALESCE(bytes, (
    SELECT b.bytes FROM ${table} b WHERE b.sandbox = c.sandbox AND b.id = c.bytes_id
  )) AS data FROM ${table} c WHERE sandbox = ? AND id = ?`, sandbox, id]
}

export interface CheckpointBlobOptions {
  readonly blobStore?: R2CheckpointBlobStore
  readonly inlineLimitBytes?: number
}

type Create = ReturnType<CheckpointStoreService["create"]>
type Scheduled = NonNullable<CheckpointStoreService["createScheduled"]>
type Commit = (insert: Create, timing: Parameters<Scheduled>[0]["timing"]) => ReturnType<Scheduled>

export function checkpoints(sql: Sql, options: CheckpointBlobOptions, commit?: Commit): CheckpointStoreService {
  const query = (operation: string, ...statements: Statement[]) =>
    sql(...statements).pipe(Effect.mapError(checkpointError(operation)))
  const defects = (operation: string) =>
    Effect.catchDefect((cause) => Effect.fail(checkpointError(operation)(cause)))
  const missing = (checkpointId: CheckpointId) => new CheckpointNotFound({ checkpointId })
  const conflict = (row: Row, expectedVersion: number) => {
    const { id, status, version } = record(row)
    return new CheckpointConflict({ checkpointId: id, status, actualStatus: status, actualVersion: version, expectedVersion })
  }
  const rejected = (sandbox: SandboxName, id: CheckpointId, version: number) =>
    Effect.gen(function* () {
      const [[row]] = yield* query("inspect", [`SELECT ${columns} FROM ${table} WHERE sandbox = ? AND id = ?`, sandbox, id])
      return yield* Effect.fail(row ? conflict(row, version) : missing(id))
    })
  const external = (row: Row) => Effect.gen(function* () {
    if (row.blob_key === null) return undefined
    if (!options.blobStore) return yield* checkpointError("get")("R2 blob store required")
    return yield* options.blobStore.get(record(row).sandbox, S.decodeUnknownSync(CheckpointId)(row.bytes_id),
      S.decodeUnknownSync(S.String)(row.blob_key))
  })
  // Resolve immutable R2 bytes before changing state. A transient read failure
  // must not strand a claim or create a child that cannot execute.
  const prefetch = (sandbox: SandboxName, id: CheckpointId) => Effect.gen(function* () {
    const [[row]] = yield* query("inspect", [
      `SELECT ${columns}, blob_key, bytes_id FROM ${table} WHERE sandbox = ? AND id = ?`, sandbox, id,
    ])
    if (!row) return yield* missing(id)
    if (row.status === "aborted") return yield* conflict(row, 0)
    return yield* external(row)
  })
  const get: CheckpointStoreService["get"] = (sandbox, id) => Effect.gen(function* () {
    const [[row]] = yield* query("get", read(sandbox, id))
    if (!row) return Option.none()
    return Option.some({ record: record(row), bytes: (yield* external(row)) ?? blob(row.data) })
  }).pipe(defects("get"))

  // Upload outside the DO transaction. Only the immutable reference and
  // alarm are committed together, so failed inserts cannot overwrite a winner.
  const prepare = (data: NewCheckpoint, bytes: Uint8Array) => Effect.gen(function* () {
    const value = decode({ ...data, status: "suspended", version: 0 })
    const key = options.blobStore && bytes.byteLength > (options.inlineLimitBytes ?? 1_048_576)
      ? yield* options.blobStore.put(value.sandbox, value.id, bytes) : null
    return Effect.gen(function* () {
      const [[created]] = yield* query("create", [
        `INSERT INTO ${table} (${columns}, bytes, bytes_id, blob_key) VALUES
          (?, ?, ?, ?, ?, ?, ?, ?, ?, 'suspended', 0, NULL, ?, ?, ?, ?, NULL, ?, ?, ?)
          ON CONFLICT (sandbox, id) DO NOTHING RETURNING id`,
        value.sandbox, value.id, value.rootId, value.parentId ?? null, value.branchId, value.effect,
        json(value.payload), json(value.input), value.label ?? null, value.createdAt,
        json(value.location), json(value.limits), json(value.timing),
        key === null ? new Uint8Array(bytes).buffer : null, key === null ? null : value.id, key,
      ])
      if (!created) return yield* rejected(data.sandbox, data.id, 0)
      return value
    }).pipe(defects("create"))
  }).pipe(defects("prepare"))
  const createScheduled: Scheduled | undefined = commit && ((data, bytes) =>
    Effect.flatMap(prepare(data, bytes), (insert) => commit(insert, data.timing)))
  return {
    create: (data, bytes) => Effect.flatten(prepare(data, bytes)),
    createScheduled,
    get,
    exportBytes: (sandbox, id) => Effect.gen(function* () {
      const value = yield* get(sandbox, id)
      return Option.isSome(value) ? value.value : yield* missing(id)
    }),
    claimForResume: (sandbox, id, version, input, lease) => Effect.gen(function* () {
      const bytes = options.blobStore ? yield* prefetch(sandbox, id) : undefined
      const { now, leaseMs } = yield* claimTiming(lease)
      const [[claimed], [row]] = yield* query("claimForResume", [
        `UPDATE ${table} SET status = 'running', version = version + 1, input_json = COALESCE(?, input_json), lease_until = ?
          WHERE sandbox = ? AND id = ? AND version = ?
            AND (status = 'suspended' OR (status = 'running' AND lease_until <= ?)) RETURNING id`,
        json(input), now + leaseMs, sandbox, id, version, now,
      ], read(sandbox, id))
      if (!row) return yield* missing(id)
      if (!claimed) return yield* conflict(row, version)
      return { record: record(row), bytes: bytes ?? blob(row.data) }
    }).pipe(defects("claimForResume")),
    createForkChild: (sandbox, parentId, child) => Effect.gen(function* () {
      const bytes = options.blobStore ? yield* prefetch(sandbox, parentId) : undefined
      const [[created], [row]] = yield* query("createForkChild", [
        `INSERT INTO ${table} (${columns}, bytes_id, blob_key)
          SELECT sandbox, ?, root_id, id, ?, effect, payload_json, ?, ?, 'running', 0, NULL,
            ?, location_json, limits_json, NULL, NULL, COALESCE(bytes_id, id), blob_key
          FROM ${table} WHERE sandbox = ? AND id = ? AND status <> 'aborted'
          ON CONFLICT (sandbox, id) DO NOTHING RETURNING id`,
        child.id, child.branchId, json(child.input), child.label ?? null, child.createdAt, sandbox, parentId,
      ], read(sandbox, child.id))
      if (!row) return yield* rejected(sandbox, parentId, 0)
      if (!created) return yield* conflict(row, 0)
      return { record: record(row), bytes: bytes ?? blob(row.data) }
    }).pipe(defects("createForkChild")),
    complete: (sandbox, id, version, outcome) => Effect.gen(function* () {
      const status = outcome._tag === "Failed" ? "failed" : outcome._tag === "Aborted" ? "aborted" : "completed"
      const [[updated]] = yield* query("complete", [
        `UPDATE ${table} SET status = ?, version = version + 1, lease_until = NULL, outcome_json = ?
          WHERE sandbox = ? AND id = ? AND status = 'running' AND version = ? RETURNING id`,
        status, json(outcome), sandbox, id, version,
      ])
      if (!updated) return yield* rejected(sandbox, id, version)
    }).pipe(defects("complete")),
    listTree: (sandbox, rootId) => Effect.gen(function* () {
      const [rows] = yield* query("listTree", [
        `SELECT ${columns} FROM ${table} WHERE sandbox = ? AND root_id = ? ORDER BY created_at ASC, id ASC`,
        sandbox, rootId,
      ])
      return rows.map(record)
    }).pipe(defects("listTree")),
  }
}

export function sessions(sql: Sql, runtime: Runtime): SessionStorageService {
  return {
    load: (sandbox, id) => sessionOperation(runtime, id, "load", Effect.gen(function* () {
      const [[row]] = yield* sql(["SELECT run_id, bytes FROM forkscript_sessions WHERE sandbox = ? AND id = ?", sandbox, id])
      return row ? Option.some({ runId: S.decodeUnknownSync(S.String)(row.run_id), bytes: blob(row.bytes) }) : Option.none()
    })),
    save: (sandbox, id, previous, next) => sessionOperation(runtime, id, "save", Effect.gen(function* () {
      const data = new Uint8Array(next.bytes).buffer
      const [[saved]] = yield* sql(previous === undefined
        ? [`INSERT INTO forkscript_sessions (sandbox, id, run_id, bytes) VALUES (?, ?, ?, ?)
             ON CONFLICT (sandbox, id) DO NOTHING RETURNING id`, sandbox, id, next.runId, data]
        : [`UPDATE forkscript_sessions SET run_id = ?, bytes = ?
             WHERE sandbox = ? AND id = ? AND run_id = ? RETURNING id`, next.runId, data, sandbox, id, previous])
      if (!saved) return yield* Effect.fail("stale turn")
    })),
    put: (sandbox, id, bytes) => sessionOperation(runtime, id, "put", Effect.gen(function* () {
      const key = crypto.randomUUID()
      yield* sql(["INSERT INTO forkscript_blobs (sandbox, id, key, bytes) VALUES (?, ?, ?, ?)",
        sandbox, id, key, new Uint8Array(bytes).buffer])
      return key
    })),
    get: (sandbox, id, key) => sessionOperation(runtime, id, "get", Effect.gen(function* () {
      const [[row]] = yield* sql(["SELECT bytes FROM forkscript_blobs WHERE sandbox = ? AND id = ? AND key = ?", sandbox, id, key])
      if (!row) return yield* Effect.fail("missing blob")
      return blob(row.bytes)
    })),
  }
}
