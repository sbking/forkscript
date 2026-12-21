import { RuntimeContext } from "alchemy/RuntimeContext"
import { Effect } from "effect"
import { CheckpointStoreError, SessionStoreError } from "../errors.js"
import type { SessionId } from "../schema.js"

export type Runtime = RuntimeContext["Service"]

// Alchemy exposes some native failures (including D1 rejections) as defects.
// Keep interruptions intact and translate failures at the storage boundary.
export function storage<A, E, F>(
  runtime: Runtime, effect: Effect.Effect<A, E, RuntimeContext>, failure: (cause: unknown) => F,
): Effect.Effect<A, F> {
  return effect.pipe(
    Effect.provideService(RuntimeContext, runtime),
    Effect.mapError(failure),
    Effect.catchDefect((cause) => Effect.fail(failure(cause))),
  )
}

export function sessionOperation<A, E>(
  runtime: Runtime, sessionId: SessionId, operation: string, effect: Effect.Effect<A, E, RuntimeContext>,
): Effect.Effect<A, SessionStoreError> {
  return storage(runtime, effect, (cause) => new SessionStoreError({ sessionId, operation, cause }))
}

export function checkpointError(operation: string): (cause: unknown) => CheckpointStoreError {
  return (cause: unknown) => new CheckpointStoreError({ operation, cause })
}

export function objectKey(prefix: string, ...parts: string[]): string {
  return prefix + parts.map(encodeURIComponent).join("/")
}
