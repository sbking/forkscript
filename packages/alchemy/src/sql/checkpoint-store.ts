import { Effect, Option, Schema } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { isSqlError } from "effect/sql/SqlError"
import type { Statement } from "effect/sql/Statement"
import type { CheckpointStoreService } from "../checkpoint.js"
import { CheckpointConflict, CheckpointNotFound, CheckpointStoreError } from "../errors.js"
import { type CheckpointId, CheckpointRecord, type SandboxName } from "../schema.js"
import { claimTiming } from "../lease.js"
import { fromSqlBytes, toSqlBytes } from "./codec.js"
import { type SqlStorageOptions, tableNames } from "./migrations.js"
import { write } from "./write.js"

interface Row {
  sandbox: string
  id: string
  root_id: string
  parent_id: string | null
  status: string
  version: number
  lease_until: number | string | null
  created_at: number | string
  inherited: string
  details: string
  resume_input: string | null
  outcome: string | null
  snapshot_id: string | null
  snapshot: unknown
}

const decode = Schema.decodeUnknownSync(CheckpointRecord)
function record(row: Row): CheckpointRecord {
  return decode({
    ...JSON.parse(row.inherited), ...JSON.parse(row.details),
    sandbox: row.sandbox, id: row.id, rootId: row.root_id, status: row.status, version: row.version,
    createdAt: Number(row.created_at), ...(row.lease_until === null ? {} : { leaseUntil: Number(row.lease_until) }),
    ...(row.parent_id === null ? {} : { parentId: row.parent_id }),
    ...(row.resume_input === null ? {} : { input: JSON.parse(row.resume_input) }),
    ...(row.outcome === null ? {} : { outcome: JSON.parse(row.outcome) }),
  })
}
const failure = (operation: string) => (cause: unknown) => new CheckpointStoreError({ operation, cause })
const missing = (checkpointId: CheckpointId) => new CheckpointNotFound({ checkpointId })

export function makeSqlCheckpointStore(
  options: SqlStorageOptions,
): Effect.Effect<CheckpointStoreService, never, SqlClient.SqlClient> {
  return Effect.gen(function* () {
    const sql = (yield* SqlClient.SqlClient).withoutTransforms()
    const table = sql(tableNames(options).checkpoints)
    const { dialect } = options
    const checkpoint = (row: Row) => Effect.gen(function* () {
      // A fork points directly to the owner, even after multiple generations.
      // The owner bytes are immutable, so this read needs no transaction.
      const bytes = row.snapshot_id === null ? row.snapshot : (yield* sql<{ snapshot: unknown }>`
        SELECT snapshot FROM ${table} WHERE sandbox = ${row.sandbox} AND id = ${row.snapshot_id}`)[0]?.snapshot
      return yield* Effect.try(() => ({ record: record(row), bytes: fromSqlBytes(bytes) }))
    })
    const read = (sandbox: SandboxName, id: CheckpointId) =>
      sql<Row>`SELECT * FROM ${table} WHERE sandbox = ${sandbox} AND id = ${id}`.pipe(Effect.map(([row]) => row))
    const rejected = (sandbox: SandboxName, id: CheckpointId, expectedVersion: number) => Effect.gen(function* () {
      const [row] = yield* sql<Pick<CheckpointRecord, "status" | "version">>`
        SELECT status, version FROM ${table} WHERE sandbox = ${sandbox} AND id = ${id}`
        .pipe(Effect.mapError(failure("inspect")))
      if (!row) return yield* missing(id)
      return yield* new CheckpointConflict({
        checkpointId: id, expectedVersion, actualVersion: row.version, status: row.status, actualStatus: row.status,
      })
    })

    // SQLite (including D1) and PostgreSQL return the exact winning row in one
    // statement. Keep MySQL's readback under the write lock until commit.
    const returning = (statement: Statement<object>, sandbox: SandboxName, id: CheckpointId) =>
      dialect === "mysql"
        ? sql.withTransaction(Effect.flatMap(write(sql, dialect, statement), (changed) =>
            changed ? read(sandbox, id) : Effect.succeed(undefined)))
        : sql<Row>`${statement} RETURNING *`.pipe(Effect.map(([row]) => row))
    const onConflict = dialect === "mysql" ? sql`` : sql`ON CONFLICT (sandbox, id) DO NOTHING`
    const duplicate = (cause: unknown) => isSqlError(cause) && cause.reason._tag === "UniqueViolation"

    const store: CheckpointStoreService = {
      create: (data, bytes) => Effect.gen(function* () {
        const { sandbox, id, parentId, rootId, effect, payload, location, limits, createdAt, ...details } = data
        const inherited = JSON.stringify({ effect, payload, location, limits })
        const changed = yield* write(sql, dialect, sql`INSERT INTO ${table}
          (sandbox, id, root_id, parent_id, status, version, created_at, inherited, details, snapshot)
          VALUES (${sandbox}, ${id}, ${rootId}, ${parentId ?? null}, 'suspended', 0, ${createdAt}, ${inherited},
            ${JSON.stringify(details)}, ${toSqlBytes(bytes, dialect)}) ${onConflict}`).pipe(
          Effect.catch((cause) => duplicate(cause) ? Effect.succeed(false) : Effect.fail(failure("create")(cause))))
        if (!changed) return yield* rejected(sandbox, id, 0)
        return { ...data, status: "suspended" as const, version: 0 }
      }),
      get: (sandbox, id) => Effect.gen(function* () {
        const row = yield* read(sandbox, id)
        return row ? Option.some(yield* checkpoint(row)) : Option.none()
      }).pipe(Effect.mapError(failure("get"))),
      exportBytes: (sandbox, id) => Effect.gen(function* () {
        const row = yield* store.get(sandbox, id)
        return Option.isSome(row) ? row.value : yield* missing(id)
      }),
      claimForResume: (sandbox, id, version, input, options) => Effect.gen(function* () {
        const { now, leaseMs } = yield* claimTiming(options)
        const row = yield* returning(sql`UPDATE ${table}
          SET status = 'running', version = version + 1, lease_until = ${now + leaseMs},
              resume_input = COALESCE(${JSON.stringify(input) ?? null}, resume_input)
          WHERE sandbox = ${sandbox} AND id = ${id} AND version = ${version}
            AND (status = 'suspended' OR (status = 'running' AND lease_until <= ${now}))`,
          sandbox, id).pipe(Effect.mapError(failure("claim")))
        if (!row) return yield* rejected(sandbox, id, version)
        return yield* checkpoint(row).pipe(Effect.mapError(failure("claim")))
      }),
      createForkChild: (sandbox, parentId, child) => Effect.gen(function* () {
        const { id, createdAt, ...details } = child
        // Copy inherited metadata and point at the original snapshot in one statement.
        // A finished parent's input, wake timing and outcome stay on that row.
        const row = yield* returning(sql`INSERT INTO ${table}
          (sandbox, id, root_id, parent_id, status, version, created_at, inherited, details, snapshot_id)
          SELECT sandbox, ${id}, root_id, id, 'running', 0, ${createdAt}, inherited, ${JSON.stringify(details)}, COALESCE(snapshot_id, id)
          FROM ${table} WHERE sandbox = ${sandbox} AND id = ${parentId} AND status <> 'aborted' ${onConflict}`, sandbox, id).pipe(
          Effect.catch((cause) => duplicate(cause) ? rejected(sandbox, id, 0) : Effect.fail(failure("fork")(cause))))
        if (!row) {
          const [parent] = yield* sql<{ status: string }>`SELECT status FROM ${table} WHERE sandbox = ${sandbox} AND id = ${parentId}`
            .pipe(Effect.mapError(failure("fork")))
          if (!parent) return yield* missing(parentId)
          if (parent.status === "aborted") return yield* rejected(sandbox, parentId, 0)
          return yield* rejected(sandbox, id, 0)
        }
        return yield* checkpoint(row).pipe(Effect.mapError(failure("fork")))
      }),
      complete: (sandbox, id, version, outcome) => Effect.gen(function* () {
        const status = outcome._tag === "Failed" ? "failed" : outcome._tag === "Aborted" ? "aborted" : "completed"
        const changed = yield* write(sql, dialect, sql`UPDATE ${table}
          SET status = ${status}, version = version + 1, lease_until = NULL, outcome = ${JSON.stringify(outcome)}
          WHERE sandbox = ${sandbox} AND id = ${id} AND status = 'running' AND version = ${version}`)
          .pipe(Effect.mapError(failure("complete")))
        if (!changed) return yield* rejected(sandbox, id, version)
      }),
      listTree: (sandbox, rootId) => Effect.gen(function* () {
        const rows = yield* sql<Row>`SELECT sandbox, id, root_id, parent_id, status, version, created_at, lease_until,
          inherited, details, resume_input, outcome FROM ${table}
          WHERE sandbox = ${sandbox} AND root_id = ${rootId} ORDER BY created_at ASC, id ASC`
        return yield* Effect.try(() => rows.map(record))
      }).pipe(Effect.mapError(failure("listTree"))),
    }
    return store
  })
}
