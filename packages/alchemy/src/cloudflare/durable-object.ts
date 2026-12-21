import { DurableObjectCallbacks } from "@alchemy.run/cloudflare/Workers/AlarmCallback"
import { DurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Context, Effect, Layer, type Scope } from "effect"
import { CheckpointStore, type CheckpointStoreService } from "../checkpoint.js"
import { SandboxConfigurationError } from "../errors.js"
import type { Sandbox } from "../sandbox.js"
import { makeCallbackWakeScheduler, WakeScheduler, type WakeSchedulerService } from "../scheduler.js"
import { SessionStorage, type SessionStorageService } from "../session.js"
import { type CheckpointBlobOptions, checkpointSchema, checkpoints, type Sql, sessionSchema, sessions } from "./sqlite.js"
import { checkpointError, type Runtime, storage } from "./storage.js"

type State = DurableObjectState["Service"]

function database(state: State, runtime: Runtime): Sql {
  return (...statements) => {
    const run = Effect.forEach(statements, ([query, ...params]) =>
      Effect.flatMap(state.storage.sql.exec(query, ...params), (cursor) => cursor.toArray()))
    return storage(runtime, statements.length === 1 ? run : state.storage.transaction(run), (cause) => cause)
  }
}

function initialize(sql: Sql, schema: Parameters<Sql>) {
  return sql(...schema).pipe(
    Effect.mapError(() => new SandboxConfigurationError({ detail: "Durable Object SQLite schema initialization failed" })),
  )
}

/** A standalone store can use an external scheduler. Supply the instance's
 * own Alchemy alarm scheduler to commit timed suspensions atomically. */
export function makeDurableObjectCheckpointStore(
  state: State, schedulerOrOptions?: WakeSchedulerService | CheckpointBlobOptions, options: CheckpointBlobOptions = {},
): Effect.Effect<CheckpointStoreService, SandboxConfigurationError, RuntimeContext> {
  return Effect.gen(function* () {
    const runtime = yield* RuntimeContext
    const sql = database(state, runtime)
    yield* initialize(sql, checkpointSchema)
    if (!schedulerOrOptions || !("schedule" in schedulerOrOptions)) return checkpoints(sql, schedulerOrOptions ?? options)
    return checkpoints(sql, options, (insert, timing) =>
      state.storage.transaction(Effect.gen(function* () {
        const record = yield* insert
        yield* schedulerOrOptions.schedule(record.id, timing, record.version)
        return record
      })).pipe(
        Effect.provideService(RuntimeContext, runtime),
        Effect.catchTag("DurableObjectStorageError", (cause) => Effect.fail(checkpointError("createScheduled")(cause))),
        Effect.catchDefect((cause) => Effect.fail(checkpointError("createScheduled")(cause))),
      ))
  })
}

export function makeDurableObjectSessionStorage(
  state: State,
): Effect.Effect<SessionStorageService, SandboxConfigurationError, RuntimeContext> {
  return Effect.gen(function* () {
    const runtime = yield* RuntimeContext
    const sql = database(state, runtime)
    yield* initialize(sql, sessionSchema)
    return sessions(sql, runtime)
  })
}

/** Build once during the Durable Object's per-instance init, while Alchemy
 * accepts callback registrations. Reuse the built context for every request. */
export function makeDurableObjectRuntimeLayers<R>(
  sandbox: Sandbox<R>, callbackName = `forkscript:${sandbox.name}`, options: CheckpointBlobOptions = {},
): Layer.Layer<CheckpointStore | SessionStorage | WakeScheduler, SandboxConfigurationError,
  DurableObjectState | RuntimeContext | Exclude<Exclude<R, WakeScheduler>, Scope.Scope>> {
  return Layer.effectContext(Effect.gen(function* () {
    const state = yield* DurableObjectState
    const session = yield* makeDurableObjectSessionStorage(state)
    // The callback cannot run until initialization has finished. Resolve
    // the store at dispatch time so nested sleeps retain the same scheduler.
    const scheduler = yield* makeCallbackWakeScheduler(callbackName, (wake) =>
      sandbox.wake(wake).pipe(Effect.provideService(CheckpointStore, store)))
    const store: CheckpointStoreService = yield* makeDurableObjectCheckpointStore(state, scheduler, options)
    return Context.make(CheckpointStore, store).pipe(
      Context.add(SessionStorage, session),
      Context.add(WakeScheduler, scheduler),
    )
  })).pipe(Layer.provide(DurableObjectCallbacks))
}
