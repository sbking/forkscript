import type { Function as LambdaFunction } from "@alchemy.run/aws/Lambda/Function"
import { SchedulerCallbacks } from "@alchemy.run/aws/Scheduler/SchedulerCallbacks"
import type { Callbacks } from "alchemy/Callback"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { Effect, type Layer, type Scope } from "effect"
import { type SandboxError, WakeSchedulerError } from "../errors.js"
import { makeCallbackWakeScheduler, type Wake, type WakeScheduler, type WakeSchedulerService } from "../scheduler.js"

type Dispatcher<R> = (wake: Wake) => Effect.Effect<unknown, SandboxError, R>
type Scheduler<R, L> = Effect.Effect<WakeSchedulerService, never,
  L | RuntimeContext | Exclude<Exclude<Exclude<R, WakeScheduler>, Scope.Scope>, Callbacks>>

/**
 * Register at Lambda init. Share a SchedulerCallbacks layer for multiple
 * callbacks in a Function. EventBridge delivers at least once with roughly
 * minute precision. Only the ID and version travel in its 8 KiB envelope.
 */
export function makeAwsWakeScheduler<R>(name: string, dispatch: Dispatcher<R>): Scheduler<R, LambdaFunction>
export function makeAwsWakeScheduler<R, L>(
  name: string, dispatch: Dispatcher<R>, callbacks: Layer.Layer<Callbacks, never, L>,
): Scheduler<R, L>
export function makeAwsWakeScheduler<R, L>(
  name: string, dispatch: Dispatcher<R>, callbacks?: Layer.Layer<Callbacks, never, L>,
): Scheduler<R, L | LambdaFunction> {
  const layer: Layer.Layer<Callbacks, never, L | LambdaFunction> = callbacks ?? SchedulerCallbacks()
  return makeCallbackWakeScheduler(name, dispatch).pipe(
    Effect.provide(layer),
    Effect.map((scheduler): WakeSchedulerService => ({
      ...scheduler,
      schedule: (id, timing, progress) => {
        // Count UTF-8 bytes in beta.88's complete target input. A recurring
        // callback must also fit when Scheduler adds its retry fields.
        const recurring = "every" in timing || "cron" in timing
        const envelope = JSON.stringify({
          source: "alchemy.callback", callback: name, id, token: "0".repeat(36),
          payload: { checkpointId: id, expectedVersion: progress },
          scheduledAt: Number.MAX_SAFE_INTEGER, progress,
          ...(recurring ? { recurrence: timing, attempts: Number.MAX_SAFE_INTEGER, retryAt: Number.MAX_SAFE_INTEGER } : {}),
        })
        if (new TextEncoder().encode(envelope).length > 8192) {
          return Effect.fail(new WakeSchedulerError({
            checkpointId: id, operation: "schedule", cause: "EventBridge target input exceeds 8 KiB",
          }))
        }
        return scheduler.schedule(id, timing, progress)
      },
    })),
  )
}
