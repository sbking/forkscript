/**
 * Flagship Demo 1: Durable Branching AI Agent + Portable Continuation Teleportation
 *
 * Demonstrates:
 *  - Level 1 (`Effect.intercept`), Level 2 (`Effect.collector`), and flat `Handlers` pipelines
 *  - Isolated transactional worlds per candidate branch (failed/pruned mutations vanish cleanly)
 *  - Shared `Effect.shared` dollar budget across branches
 *  - `k.abort()` unwinding `finally` resource cleanup while skipping `catch`
 *  - `Host.effect` pausing mid-workflow and sealing live execution state to authenticated bytes (`k.toBytes()`)
 *  - Cryptographic rejection of wrong keys and 1-bit tampering
 *  - Resuming the exact same bytes in a brand-new runtime with a hot-swapped production LLM handler
 *  - Optional `forkscript/effect` Effect TS `Layer` / `Context.Service` variant
 */

import { Context, Effect as Fx } from "effect"
import { ForkScript, Host } from "../src/index.js"
import { ForkScript as EffectForkScript, Host as EffectHost } from "../src/effect/index.js"

export const AGENT_GUEST_TS = `
interface CandidateResult {
  readonly strategy: string
  readonly score: number
  readonly patch: string
  readonly files: Record<string, string>
}

interface ApprovalDecision {
  readonly approved: boolean
  readonly reviewer: string
  readonly note?: string
}

const LLM = defineEffect("LLM", {
  complete: (prompt: string) => returns<string>(),
})

const Workspace = defineEffect("Workspace", {
  read: (path: string) => returns<string>(),
  write: (path: string, content: string) => returns<void>(),
  snapshot: () => returns<Record<string, string>>(),
})

const Planner = defineEffect("Planner", {
  branch: <T>(options: T[]) => returns<T>(),
  prune: (reason: string) => returns<never>(),
})

const Approval = defineEffect("Approval", {
  request: (payload: {
    readonly ticketId: string
    readonly winner: CandidateResult
    readonly budgetUsed: number
  }) => returns<ApprovalDecision>(),
})

const lockTrace: string[] = []
const budgetSpent = Effect.shared(0)

// Level 1 middleware: copy-on-write transactional workspace overlay per branch (no k!)
const overlayWorkspace = (initialFiles: Record<string, string>) =>
  Effect.intercept(Workspace, () => {
    const files: Record<string, string> = { ...initialFiles }
    return {
      read(path: string) {
        return files[path] ?? ""
      },
      write(path: string, content: string) {
        files[path] = content
      },
      snapshot() {
        return { ...files }
      },
    }
  })

// Level 2 handler: shared dollar budget across ALL forked branches via Effect.shared.
// When a candidate exceeds the budget, k.abort() unwinds the candidate's try/finally locks
// (skipping catch) before pruning the branch cleanly in the outer Planner collector.
const withDollarBudget = (spent: { value: number }, limitDollars: number, costPerCall: number) =>
  Effect.handler(LLM, {
    complete(prompt: string, k: any) {
      if (spent.value + costPerCall > limitDollars) {
        const reason = "budget exceeded ($" + spent.value.toFixed(2) + "/$" + limitDollars.toFixed(2) + ")"
        k.abort(reason)
        return Planner.prune(reason)
      }
      spent.value = Math.round((spent.value + costPerCall) * 100) / 100
      return k.resume(LLM.complete(prompt))
    },
  })

// Level 2 collector: forks every candidate into its own isolated transactional world
const beamSearch = () =>
  Effect.collector(Planner, {
    return(candidate: CandidateResult) {
      return [candidate]
    },
    branch(options: any[], k: any) {
      const surviving: any[] = []
      for (const opt of options) {
        surviving.push(...k.resume(opt))
      }
      return surviving
    },
    prune(reason: string, k: any) {
      lockTrace.push("prune:" + reason)
      k.abort(reason)
      return []
    },
  })

function exploreFixCandidates(): CandidateResult {
  const strategy = Planner.branch(["minimal-patch", "index-refactor", "full-rewrite"])
  lockTrace.push("lock:acquire:" + strategy)
  try {
    const original = Workspace.read("src/router.ts")
    // Write a speculative partial edit in this branch's isolated world before calling the LLM
    Workspace.write("src/router.ts", original + "\\n// speculative:" + strategy)
    const patch = LLM.complete("plan:" + strategy)
    Workspace.write("src/router.ts", original + "\\n// patch:" + patch)
    const score = strategy === "index-refactor" ? 96 : strategy === "minimal-patch" ? 84 : 99
    return { strategy, score, patch, files: Workspace.snapshot() }
  } catch (err) {
    lockTrace.push("catch:SHOULD_NOT_RUN:" + String(err))
    throw err
  } finally {
    lockTrace.push("lock:release:" + strategy)
  }
}

const candidates = Handlers
  .use(beamSearch())
  .use(overlayWorkspace({ "src/router.ts": "export const route = (p: string) => p;" }))
  .use(withDollarBudget(budgetSpent, 1.0, 0.5))
  .run(exploreFixCandidates)

const winner = candidates.reduce((best, cur) => (cur.score > best.score ? cur : best))

// Unhandled effect handled on the host by Host.effect -> captures authenticated continuation bytes and suspends!
const decision = Approval.request({
  ticketId: "CHG-409",
  winner,
  budgetUsed: budgetSpent.value,
})

if (!decision.approved) {
  return {
    status: "cancelled",
    reviewer: decision.reviewer,
    winnerStrategy: winner.strategy,
    candidatesCount: candidates.length,
    lockTrace,
  }
}

// Resumed in Runtime V2 with a hot-swapped production LLM handler!
const releaseNotes = LLM.complete("release-notes:" + winner.strategy + ":approved-by-" + decision.reviewer)

return {
  status: "deployed",
  reviewer: decision.reviewer,
  winner,
  candidatesCount: candidates.length,
  budgetUsed: budgetSpent.value,
  releaseNotes,
  lockTrace,
}
`

export type DurableAgentDemoOutput = {
  readonly paused: {
    readonly status: string
    readonly ticketId: string
    readonly sealedBytesLength: number
    readonly magic: string
  }
  readonly security: {
    readonly wrongKeyRejected: string
    readonly tamperedBitRejected: string
  }
  readonly approvedOutcome: Record<string, unknown>
  readonly deniedOutcome: Record<string, unknown>
}

export async function runDurableBranchingAgent(): Promise<DurableAgentDemoOutput> {
  const continuationKey = crypto.getRandomValues(new Uint8Array(32))
  let sealedBytes: Uint8Array | undefined

  // Runtime V1: Draft model + Approval gate that freezes the continuation to authenticated bytes
  const runtimeV1 = ForkScript.make({
    continuationKey,
    effects: () => ({
      "LLM.complete": async (prompt: unknown) => `v1-draft[${String(prompt)}]`,
      "Approval.request": Host.effect(async (req: { ticketId: string; winner: unknown; budgetUsed: number }, k) => {
        sealedBytes = k.toBytes()
        return {
          status: "awaiting_approval",
          ticketId: req.ticketId,
          winner: req.winner,
          budgetUsed: req.budgetUsed,
        }
      }),
    }),
  })

  const pausedRes = await runtimeV1.execute(AGENT_GUEST_TS)
  if (!pausedRes.ok) {
    throw new Error(`Demo 1 pause failed (${pausedRes.error.kind}): ${pausedRes.error.message}`)
  }
  if (!sealedBytes) {
    throw new Error("Expected Host.effect to capture sealed continuation bytes.")
  }

  const magic = new TextDecoder().decode(sealedBytes.subarray(0, 8))

  // Security check 1: a different runtime without the shared key refuses the bytes before decoding
  let wrongKeyRejected = ""
  try {
    await ForkScript.make().resumeContinuation(sealedBytes, { approved: true, reviewer: "mallory" })
    throw new Error("Expected wrong key to reject continuation bytes.")
  } catch (err) {
    wrongKeyRejected = err instanceof Error ? err.message : String(err)
  }

  // Runtime V2: Fresh runtime sharing continuationKey with a hot-swapped production LLM handler
  const runtimeV2 = ForkScript.make({
    continuationKey,
    effects: () => ({
      "LLM.complete": async (prompt: unknown) => `v2-prod-verified[${String(prompt)}]`,
    }),
  })

  // Security check 2: 1-bit ciphertext/tag tamper detection
  const tampered = sealedBytes.slice()
  tampered[tampered.length - 3]! ^= 0x01
  let tamperedBitRejected = ""
  try {
    await runtimeV2.resumeContinuation(tampered, { approved: true, reviewer: "mallory" })
    throw new Error("Expected 1-bit tamper to reject continuation bytes.")
  } catch (err) {
    tamperedBitRejected = err instanceof Error ? err.message : String(err)
  }

  // Resume Branch A: Approved -> continues with V2 production LLM handler
  const approvedRes = await runtimeV2.resumeContinuation(sealedBytes, {
    approved: true,
    reviewer: "alice",
  })
  if (!approvedRes.ok) {
    throw new Error(`Demo 1 approved resume failed (${approvedRes.error.kind}): ${approvedRes.error.message}`)
  }

  // Resume Branch B: Denied -> counterfactual rollback from the exact same frozen bytes
  const deniedRes = await runtimeV2.resumeContinuation(sealedBytes, {
    approved: false,
    reviewer: "policy-bot",
  })
  if (!deniedRes.ok) {
    throw new Error(`Demo 1 denied resume failed (${deniedRes.error.kind}): ${deniedRes.error.message}`)
  }

  const pausedVal = pausedRes.value as { status: string; ticketId: string }
  return {
    paused: {
      status: pausedVal.status,
      ticketId: pausedVal.ticketId,
      sealedBytesLength: sealedBytes.byteLength,
      magic,
    },
    security: {
      wrongKeyRejected,
      tamperedBitRejected,
    },
    approvedOutcome: approvedRes.value as Record<string, unknown>,
    deniedOutcome: deniedRes.value as Record<string, unknown>,
  }
}

export async function runEffectLayerVariant() {
  class ModelService extends Context.Service<ModelService, { readonly complete: (prompt: string) => string }>()(
    "ModelService",
  ) {}
  class TicketStore extends Context.Service<
    TicketStore,
    { readonly save: (ticketId: string, bytes: Uint8Array) => void; readonly get: (ticketId: string) => Uint8Array }
  >()("TicketStore") {}

  const storeMap = new Map<string, Uint8Array>()
  const storeImpl = {
    save: (id: string, bytes: Uint8Array) => {
      storeMap.set(id, bytes)
    },
    get: (id: string) => {
      const bytes = storeMap.get(id)
      if (!bytes) throw new Error(`Missing ticket ${id}`)
      return bytes
    },
  }

  const continuationKey = crypto.getRandomValues(new Uint8Array(32))
  const fxRuntime = EffectForkScript.make({
    continuationKey,
    effects: () => ({
      "LLM.complete": EffectHost.fn(([prompt]) => Fx.map(ModelService, (svc) => svc.complete(String(prompt)))),
      "Approval.request": EffectHost.effect((req: { ticketId: string; summary: string }, k) =>
        Fx.map(TicketStore, (store) => {
          store.save(req.ticketId, k.toBytes())
          return { status: "paused", ticketId: req.ticketId, summary: req.summary }
        }),
      ),
    }),
  })

  const guestCode = `
    const LLM = defineEffect("LLM", { complete: (p: string) => returns<string>() })
    const Approval = defineEffect("Approval", {
      request: (r: { ticketId: string; summary: string }) => returns<{ approved: boolean; by: string }>(),
    })
    const draft = LLM.complete("migration-plan")
    const gate = Approval.request({ ticketId: "FX-101", summary: draft })
    if (!gate.approved) return { status: "rejected", by: gate.by }
    const report = LLM.complete("announce:" + gate.by)
    return { status: "shipped", draft, report, by: gate.by }
  `

  const paused = await Fx.runPromise(
    fxRuntime.execute(guestCode).pipe(
      Fx.provideService(ModelService, { complete: (p) => `draft-layer(${p})` }),
      Fx.provideService(TicketStore, storeImpl),
    ),
  )
  if (!paused.ok) throw new Error(`Effect Layer pause failed: ${paused.error.message}`)

  const resumed = await Fx.runPromise(
    fxRuntime.resumeContinuation(storeImpl.get("FX-101"), { approved: true, by: "staff-eng" }).pipe(
      Fx.provideService(ModelService, { complete: (p) => `prod-layer(${p})` }),
      Fx.provideService(TicketStore, storeImpl),
    ),
  )
  if (!resumed.ok) throw new Error(`Effect Layer resume failed: ${resumed.error.message}`)

  return { paused: paused.value, resumed: resumed.value }
}

if (import.meta.main) {
  const out = await runDurableBranchingAgent()
  const fx = await runEffectLayerVariant()
  console.log("=== Demo 1: Durable Branching Agent ===")
  console.log(JSON.stringify({ promiseApi: out, effectLayerApi: fx }, null, 2))
}
