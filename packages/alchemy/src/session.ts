import { Context, Effect, Option } from "effect"
import { toBytes, type Runtime } from "forkscript/effect"
import { governed, newBranch } from "./capability.js"
import { type SandboxCapabilityDenied, SandboxExecutionError, SessionStoreError } from "./errors.js"
import type { SandboxName, SessionId } from "./schema.js"

export interface SavedSession {
  readonly runId: string
  readonly bytes: Uint8Array
}
export interface SessionStorageService {
  readonly load: (sandbox: SandboxName, id: SessionId) => Effect.Effect<Option.Option<SavedSession>, SessionStoreError>
  /** Compare previousRunId (undefined on first write) before committing this idle snapshot. */
  readonly save: (
    sandbox: SandboxName, id: SessionId, previousRunId: string | undefined, next: SavedSession,
  ) => Effect.Effect<void, SessionStoreError>
  readonly put: (sandbox: SandboxName, id: SessionId, bytes: Uint8Array) => Effect.Effect<string, SessionStoreError>
  readonly get: (sandbox: SandboxName, id: SessionId, key: string) => Effect.Effect<Uint8Array, SessionStoreError>
}
export interface SessionStorage { readonly SessionStorage: unique symbol }
export const SessionStorage: Context.Service<SessionStorage, SessionStorageService> =
  Context.Service("@forkscript/alchemy/SessionStorage")

type SessionAction<A, R> = Effect.Effect<A, SandboxExecutionError | SandboxCapabilityDenied | SessionStoreError, SessionStorage | R>

export interface AlchemySession<R = never> {
  readonly id: SessionId
  readonly eval: (code: string) => SessionAction<Runtime.Result, R>
  readonly save: () => SessionAction<SavedSession, R>
  /** Restore a trusted idle snapshot from this session, retaining the same blob store. */
  readonly restore: (snapshot: SavedSession) => SessionAction<void, R>
  readonly unload: (names?: ReadonlyArray<string>) => SessionAction<Runtime.UnloadResult, R>
  readonly trim: (options?: Runtime.TrimOptions) => SessionAction<Runtime.TrimResult, R>
}

/** Each operation owns a private restored VM. Failure or interruption discards
 * it, leaving the last committed turn and all of its cold blobs intact. */
export function makeSession<R>(
  sandbox: SandboxName, id: SessionId, runtime: Effect.Effect<Runtime.Runtime<R>, SandboxExecutionError>,
  authorize: Effect.Effect<void, SandboxCapabilityDenied>,
): AlchemySession<R> {
  const executionError = (cause: unknown) => new SandboxExecutionError({ sandbox, cause })
  const turn = <A, E>(
    action: (session: Runtime.Session<R>, runId: string) => Effect.Effect<A, E, R>,
    commit: (value: A) => boolean = () => true,
    snapshotToRestore?: SavedSession,
  ): SessionAction<{ readonly value: A; readonly saved?: SavedSession }, R> =>
    Effect.gen(function* () {
      yield* authorize
      const storage = yield* SessionStorage
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      // The VM's Promise bridge may wrap a blob failure in a SuspendError or
      // a guest diagnostic. Keep the typed storage failure for the caller.
      let storageError: SessionStoreError | undefined
      const bridge = <T>(effect: Effect.Effect<T, SessionStoreError>) =>
        run(effect.pipe(Effect.tapError((error) => Effect.sync(() => { storageError = error }))))
      const store: Runtime.SessionStore = {
        put: (bytes) => bridge(storage.put(sandbox, id, bytes)),
        get: (key) => bridge(storage.get(sandbox, id, key)),
      }
      const vm = yield* runtime
      const previous = Option.getOrUndefined(yield* storage.load(sandbox, id))
      const source = snapshotToRestore ?? previous
      const session = source
        ? yield* vm.experimental.restore(source.bytes, { store }).pipe(Effect.mapError(executionError))
        : vm.experimental.session({ store })
      const runId = crypto.randomUUID()
      const value = yield* governed(sandbox, newBranch(), action(session, runId).pipe(
        Effect.mapError((error) => storageError ?? executionError(error)),
      ))
      if (storageError) return yield* Effect.fail(storageError)
      if (!commit(value)) return { value }
      const snapshot = yield* session.save().pipe(Effect.mapError(executionError))
      const bytes = yield* Effect.try({ try: () => toBytes(snapshot), catch: executionError })
      const saved = { runId, bytes }
      yield* storage.save(sandbox, id, previous?.runId, saved)
      return { value, saved }
    })
  return {
    id,
    eval: (code) => turn((session, runId) => session.eval(code, { runId }), (result) => result.ok)
      .pipe(Effect.map(({ value }) => value)),
    save: () => turn(() => Effect.void).pipe(Effect.map(({ saved }) => saved!)),
    restore: (saved) => Effect.asVoid(turn(() => Effect.void, () => true, saved)),
    unload: (names) => turn((session) => session.unload(names)).pipe(Effect.map(({ value }) => value)),
    trim: (options) => turn((session) => session.trim(options)).pipe(Effect.map(({ value }) => value)),
  }
}
