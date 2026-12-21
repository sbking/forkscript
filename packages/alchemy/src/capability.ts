import * as Graph from "alchemy/CapabilityGraph"
import { CurrentRuntimeContext } from "alchemy/RuntimeContext"
import { Cause, Context, Effect, Equal, Exit, Option, Schema as S, Supervisor } from "effect"
import { SandboxCapabilityDenied } from "./errors.js"
import { BranchId, type SandboxName } from "./schema.js"

export interface Branch {
  readonly branchId: BranchId
  readonly scopedKey: (callKey: string) => string
}

export const BranchContext: Context.Reference<Branch | undefined> =
  Context.Reference<Branch | undefined>("@forkscript/alchemy/BranchContext", { defaultValue: () => undefined })

export function newBranch(): Branch {
  return branchFor(BranchId.make(crypto.randomUUID()))
}

export function branchFor(branchId: BranchId): Branch {
  return { branchId, scopedKey: (key) => `${branchId}:${key}` }
}

export function referSandbox(name: string): Effect.Effect<void> {
  return Graph.refer("uses", "Sandbox", name)
}

const policySchema = S.Struct({ bindings: S.Array(S.String), terms: S.Record(S.String, S.Array(S.Int)) })

export const currentPolicy: Effect.Effect<Graph.Policy | undefined> = Effect.gen(function* () {
  const policy = yield* Graph.CurrentPolicy
  if (policy) return policy
  const runtime = yield* CurrentRuntimeContext
  if (!runtime) return undefined
  const raw = yield* runtime.get<unknown>(Graph.POLICY_KEY)
  return Option.getOrUndefined(typeof raw === "string"
    ? S.decodeUnknownOption(S.fromJsonString(policySchema))(raw)
    : S.decodeUnknownOption(policySchema)(raw))
})

// Alchemy guards capture a policy when the client is acquired. Providing a
// different (or previously absent) policy later cannot retrofit that guard.
export function checkPolicy(
  name: SandboxName, strict: boolean, acquired: Graph.Policy | undefined,
): Effect.Effect<void, SandboxCapabilityDenied> {
  if (!strict) return Effect.void
  return Effect.flatMap(currentPolicy, (policy) =>
    policy && S.is(policySchema)(policy) && Object.hasOwn(policy.terms, `Sandbox:${name}`) &&
    Equal.equals(acquired, policy) && policy.terms[`Sandbox:${name}`].every((i) => i >= 0 && i < policy.bindings.length)
      ? Effect.void
      : Effect.fail(new SandboxCapabilityDenied({ sandbox: name, binding: Graph.POLICY_KEY, targets: [name] })))
}

function denied(cause: Cause.Cause<unknown>, sandbox: SandboxName) {
  for (const reason of cause.reasons) {
    if (Cause.isDieReason(reason) && reason.defect instanceof Graph.CapabilityDenied) {
      const { binding, targets } = reason.defect
      return new SandboxCapabilityDenied({ sandbox, binding, targets })
    }
  }
}

/**
 * ForkScript starts each Host.fn, durable phase and Host.fx with runForkWith
 * using the execution context. Observe those fibers before the VM converts
 * their defects to guest errors, even if the guest catches the rejection.
 */
export function governed<A, E, R>(
  sandbox: SandboxName, branch: Branch, effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SandboxCapabilityDenied, R> {
  return Effect.gen(function* () {
    let violation: SandboxCapabilityDenied | undefined
    const observer: Supervisor.Supervisor = {
      onStart() {}, onBlock() {}, onUnblock() {},
      onEnd(_, exit) {
        if (Exit.isFailure(exit)) violation ??= denied(exit.cause, sandbox)
      },
    }
    const result = yield* effect.pipe(
      Graph.calling("Sandbox", sandbox),
      Effect.provideService(BranchContext, branch),
      Effect.withSupervisor(observer),
      Effect.exit,
    )
    if (violation) return yield* Effect.fail(violation)
    return yield* result
  })
}
