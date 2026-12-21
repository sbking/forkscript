import { Effect, Option } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { SessionStoreError } from "../errors.js"
import type { SessionId } from "../schema.js"
import type { SessionStorageService } from "../session.js"
import { fromSqlBytes, toSqlBytes } from "./codec.js"
import { type SqlStorageOptions, tableNames } from "./migrations.js"
import { write } from "./write.js"

export function makeSqlSessionStorage(
  options: SqlStorageOptions,
): Effect.Effect<SessionStorageService, never, SqlClient.SqlClient> {
  return Effect.gen(function* () {
    const sql = (yield* SqlClient.SqlClient).withoutTransforms()
    const names = tableNames(options)
    const sessions = sql(names.sessions), blobs = sql(names.blobs)
    const failure = (sessionId: SessionId, operation: string) => (cause: unknown) =>
      new SessionStoreError({ sessionId, operation, cause })
    const storage: SessionStorageService = {
      load: (sandbox, id) => Effect.gen(function* () {
        const [row] = yield* sql<{ run_id: string; snapshot: unknown }>`
          SELECT run_id, snapshot FROM ${sessions} WHERE sandbox = ${sandbox} AND id = ${id}`
        if (!row) return Option.none()
        const bytes = yield* Effect.try(() => fromSqlBytes(row.snapshot))
        return Option.some({ runId: row.run_id, bytes })
      }).pipe(Effect.mapError(failure(id, "load"))),
      save: (sandbox, id, previous, next) => Effect.gen(function* () {
        const bytes = toSqlBytes(next.bytes, options.dialect)
        const changed = yield* write(sql, options.dialect, previous === undefined
          ? sql`INSERT INTO ${sessions} (sandbox, id, run_id, snapshot)
              VALUES (${sandbox}, ${id}, ${next.runId}, ${bytes})`
          : sql`UPDATE ${sessions} SET run_id = ${next.runId}, snapshot = ${bytes}
              WHERE sandbox = ${sandbox} AND id = ${id} AND run_id = ${previous}`)
        if (!changed) return yield* Effect.fail("stale turn")
      }).pipe(Effect.mapError(failure(id, "save"))),
      put: (sandbox, id, bytes) => Effect.gen(function* () {
        const key = crypto.randomUUID()
        yield* sql`INSERT INTO ${blobs} (sandbox, id, blob_id, snapshot)
          VALUES (${sandbox}, ${id}, ${key}, ${toSqlBytes(bytes, options.dialect)})`
        return key
      }).pipe(Effect.mapError(failure(id, "put"))),
      get: (sandbox, id, key) => Effect.gen(function* () {
        const [row] = yield* sql<{ snapshot: unknown }>`SELECT snapshot FROM ${blobs}
          WHERE sandbox = ${sandbox} AND id = ${id} AND blob_id = ${key}`
        if (!row) return yield* Effect.fail("missing blob")
        return yield* Effect.try(() => fromSqlBytes(row.snapshot))
      }).pipe(Effect.mapError(failure(id, "get"))),
    }
    return storage
  })
}
