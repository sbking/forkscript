import { Clock, Effect } from "effect"
import type { ClaimOptions } from "./checkpoint.js"

export const defaultClaimLeaseMs = 60_000

export function claimTiming(options?: ClaimOptions): Effect.Effect<ClaimOptions> {
  return options ? Effect.succeed(options)
    : Effect.map(Clock.currentTimeMillis, (now) => ({ now, leaseMs: defaultClaimLeaseMs }))
}
