import type { QueryDatabaseClient } from "@alchemy.run/cloudflare/D1/QueryDatabase"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Effect } from "effect"
import type { CheckpointStoreService } from "../checkpoint.js"
import { SandboxConfigurationError } from "../errors.js"
import type { SessionStorageService } from "../session.js"
import { type CheckpointBlobOptions, checkpointSchema, checkpoints, type Sql, sessionSchema, sessions } from "./sqlite.js"
import { type Runtime, storage } from "./storage.js"

export interface D1Options {
  /** Set to false when the tables have already been provisioned by migrations. */
  readonly initialize?: boolean
}

function database(db: QueryDatabaseClient, runtime: Runtime): Sql {
  return (...statements) => storage(runtime, Effect.suspend(() => {
    const prepared = statements.map(([query, ...params]) => {
      const statement = db.prepare(query)
      return params.length ? statement.bind(...params) : statement
    })
    // Use the guarded binding even for one statement. prepare() alone is
    // synchronous and the resulting statement does not carry a policy guard.
    return db.batch<Record<string, unknown>>(prepared).pipe(Effect.map((results) => results.map((r) => r.results)))
  }), (cause) => cause)
}

function initialize(sql: Sql, schema: Parameters<Sql>, options: D1Options) {
  return options.initialize === false ? Effect.void : sql(...schema).pipe(
    Effect.mapError(() => new SandboxConfigurationError({ detail: "D1 schema initialization failed" })),
  )
}

export function makeD1CheckpointStore(
  db: QueryDatabaseClient, options: D1Options & CheckpointBlobOptions = {},
): Effect.Effect<CheckpointStoreService, SandboxConfigurationError, RuntimeContext> {
  return Effect.gen(function* () {
    const sql = database(db, yield* RuntimeContext)
    yield* initialize(sql, checkpointSchema, options)
    return checkpoints(sql, options)
  })
}

export function makeD1SessionStorage(
  db: QueryDatabaseClient, options: D1Options = {},
): Effect.Effect<SessionStorageService, SandboxConfigurationError, RuntimeContext> {
  return Effect.gen(function* () {
    const runtime = yield* RuntimeContext
    const sql = database(db, runtime)
    yield* initialize(sql, sessionSchema, options)
    return sessions(sql, runtime)
  })
}
