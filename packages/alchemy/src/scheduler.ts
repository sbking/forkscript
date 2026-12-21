import { makeCallback, type Callbacks, type CallbackStatus } from "alchemy/Callback"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Context, Effect, type Scope } from "effect"
import { type SandboxError, WakeSchedulerError } from "./errors.js"
import type { CheckpointId, WakeTiming } from "./schema.js"

export interface Wake {
  readonly checkpointId: CheckpointId
  readonly expectedVersion: number
}

export interface WakeSchedulerService {
  readonly schedule: (id: CheckpointId, timing: WakeTiming, progress: number) => Effect.Effect<void, WakeSchedulerError>
  readonly cancel: (id: CheckpointId) => Effect.Effect<void, WakeSchedulerError>
  readonly getStatus: (id: CheckpointId) => Effect.Effect<CallbackStatus | undefined, WakeSchedulerError>
}
export interface WakeScheduler { readonly WakeScheduler: unique symbol }
export const WakeScheduler: Context.Service<WakeScheduler, WakeSchedulerService> =
  Context.Service("@forkscript/alchemy/WakeScheduler")

/** Register during Alchemy init. The store's versioned claim is the dispatch gate. */
export function makeCallbackWakeScheduler<R>(
  name: string, dispatch: (wake: Wake) => Effect.Effect<unknown, SandboxError, R>,
): Effect.Effect<WakeSchedulerService, never, Callbacks | RuntimeContext | Exclude<Exclude<R, WakeScheduler>, Scope.Scope>> {
  return Effect.gen(function* () {
    const runtime = yield* RuntimeContext
    const callback = yield* makeCallback(name, (wake: Wake) =>
      Effect.suspend(() => dispatch(wake)).pipe(
        Effect.provideService(WakeScheduler, scheduler),
        Effect.catchTag(["CheckpointNotFound", "SandboxCapabilityDenied"], (error) =>
          Effect.logWarning("Ignoring undeliverable sandbox wake", wake.checkpointId, error._tag)),
        Effect.catchTag("CheckpointConflict", (error) => {
          const status = error.actualStatus
          return status === "completed" || status === "failed" || status === "aborted" ||
            (status === "suspended" && error.actualVersion > wake.expectedVersion) ? Effect.void : Effect.fail(error)
        }),
        Effect.orDie,
      ))
    const wrap = <A>(checkpointId: CheckpointId, operation: string, effect: Effect.Effect<A, unknown, RuntimeContext>) =>
      effect.pipe(
        Effect.provideService(RuntimeContext, runtime),
        Effect.mapError((cause) => new WakeSchedulerError({ checkpointId, operation, cause })),
      )
    const scheduler: WakeSchedulerService = {
      schedule: (id, timing, progress) => wrap(id, "schedule", callback.schedule(id, {
        ...timing, progress, payload: { checkpointId: id, expectedVersion: progress },
      })),
      cancel: (id) => wrap(id, "cancel", callback.cancel(id)),
      getStatus: (id) => wrap(id, "inspect", callback.getStatus(id)),
    }
    return scheduler
  })
}
