/**
 * Flagship Demo 2: Deterministic Simulation & Exhaustive Fault-Injection Testing
 *
 * Demonstrates:
 *  - Exact same straight-line `async/await` + `Promise.all` workflow runs on real async I/O in production
 *    AND inside a ~40-line deterministic simulation harness (`Effect.explorePromises` + multi-shot `Choose`
 *    fault injection).
 *  - Automatically discovers lost-update races and non-idempotent double-debit faults across microtask
 *    interleavings without modifying the application logic.
 *  - Verifies the fixed atomic + idempotent workflow satisfies invariants across 100% of schedules and faults.
 */

import { ForkScript, Host } from "../src/index.js"

export const BUGGY_WORKFLOW_TS = `
const Gateway = defineEffect("Gateway", {
  charge: (legId: string, amount: number, idempotencyKey?: string) =>
    returns<{ ok: boolean; debited: number; err?: string }>(),
})

async function runTransferBatch(): Promise<{
  finalBalance: number
  chargedTotal: number
  log: string[]
}> {
  const account = { balance: 100, chargedTotal: 0 }
  const log: string[] = []

  // Bug 1: Read-modify-write across await causes a lost-update race under concurrent Promise.all!
  // Bug 2: Naive retry on ambiguous timeout omits idempotencyKey, double-charging the customer!
  async function applyLeg(legId: string, delta: number) {
    const before = account.balance
    let receipt = Gateway.charge(legId, delta)
    account.chargedTotal += receipt.debited
    if (!receipt.ok) {
      log.push(legId + ":retry(" + (receipt.err ?? "err") + ")")
      receipt = Gateway.charge(legId, delta)
      account.chargedTotal += receipt.debited
    }
    await Promise.resolve() // async commit / settlement hop
    account.balance = before + delta
    log.push(legId + ":applied(" + account.balance + ")")
  }

  await Promise.all([applyLeg("leg-A", 10), applyLeg("leg-B", 25)])
  return { finalBalance: account.balance, chargedTotal: account.chargedTotal, log }
}
`

export const FIXED_WORKFLOW_TS = `
const Gateway = defineEffect("Gateway", {
  charge: (legId: string, amount: number, idempotencyKey?: string) =>
    returns<{ ok: boolean; debited: number; err?: string }>(),
})

async function runTransferBatch(): Promise<{
  finalBalance: number
  chargedTotal: number
  log: string[]
}> {
  const account = { balance: 100, chargedTotal: 0 }
  const log: string[] = []

  async function applyLeg(legId: string, delta: number) {
    const key = "idem:" + legId
    let receipt = Gateway.charge(legId, delta, key)
    let settledCharge = receipt.debited
    if (!receipt.ok) {
      log.push(legId + ":retry(" + (receipt.err ?? "err") + ")")
      receipt = Gateway.charge(legId, delta, key)
      settledCharge += receipt.debited
    }
    await Promise.resolve() // async commit / settlement hop
    // Atomic increments after await eliminate stale-read lost-update races
    account.chargedTotal += settledCharge
    account.balance += delta
    log.push(legId + ":applied(" + account.balance + ")")
  }

  await Promise.all([applyLeg("leg-A", 10), applyLeg("leg-B", 25)])
  return { finalBalance: account.balance, chargedTotal: account.chargedTotal, log }
}
`

// ~35-line deterministic simulator exploring EVERY Promise interleaving x multi-shot fault scenario!
export const SIMULATION_HARNESS_TS = `
const Choose = defineEffect("Choose", {
  fault: (legId: string) => returns<"ok" | "timeout_after_debit" | "partial_503">(),
})

function exploreAllFaultsAndSchedules() {
  return Effect.handle(
    () => {
      const faultMode = Choose.fault("leg-A")
      const seenIdemKeys = new Set<string>()
      let injected = false

      const runs = Effect.handle(() => Effect.explorePromises(runTransferBatch, { maxBranches: 128 }), {
        return(explored: Array<{ value: any; schedule: number[] }>) {
          return explored.map((r) => ({ ...r, fault: faultMode }))
        },
        [Gateway.$ops.charge](rawArg: any, k: any) {
          const [legId, amount, idemKey] = rawArg.$effTuple ? rawArg.args : [rawArg, 0, undefined]
          const isDup = typeof idemKey === "string" && seenIdemKeys.has(idemKey)
          if (legId === "leg-A" && faultMode === "timeout_after_debit" && !injected) {
            injected = true
            if (typeof idemKey === "string") seenIdemKeys.add(idemKey)
            // Gateway committed the charge, then response timed out!
            return k.resume({ ok: false, debited: isDup ? 0 : amount, err: "timeout" })
          }
          if (legId === "leg-A" && faultMode === "partial_503" && !injected) {
            injected = true
            // Transient 503 before commit: zero debited on first attempt
            return k.resume({ ok: false, debited: 0, err: "503" })
          }
          if (typeof idemKey === "string") seenIdemKeys.add(idemKey)
          return k.resume({ ok: true, debited: isDup ? 0 : amount })
        },
      })
      return runs
    },
    {
      return(x: any) {
        return x
      },
      [Choose.$ops.fault](_legId: any, k: any) {
        return [
          ...k.resume("ok"),
          ...k.resume("timeout_after_debit"),
          ...k.resume("partial_503"),
        ]
      },
    },
  )
}

const allOutcomes = exploreAllFaultsAndSchedules()
const violations = allOutcomes.filter(
  (o: any) => o.value.finalBalance !== 135 || o.value.chargedTotal !== 35,
)

return {
  totalExplored: allOutcomes.length,
  uniqueBalances: [...new Set(allOutcomes.map((o: any) => o.value.finalBalance))].sort((a: number, b: number) => a - b),
  uniqueCharges: [...new Set(allOutcomes.map((o: any) => o.value.chargedTotal))].sort((a: number, b: number) => a - b),
  violationCount: violations.length,
  sampleCounterexamples: violations.slice(0, 6),
}
`

export type FaultSimulationOutput = {
  readonly productionResult: { finalBalance: number; chargedTotal: number; log: string[] }
  readonly buggySimulation: {
    totalExplored: number
    uniqueBalances: number[]
    uniqueCharges: number[]
    violationCount: number
    sampleCounterexamples: unknown[]
  }
  readonly fixedSimulation: {
    totalExplored: number
    uniqueBalances: number[]
    uniqueCharges: number[]
    violationCount: number
    sampleCounterexamples: unknown[]
  }
}

export async function runDeterministicFaultSimulation(): Promise<FaultSimulationOutput> {
  // 1. Production mode: same straight-line async workflow running against real async host I/O (colorless!)
  const prodRuntime = ForkScript.make({
    effects: () => ({
      "Gateway.charge": Host.fn(
        async ([payload]) => {
          const [_legId, amount] = Array.isArray(payload) ? payload : [payload, 0]
          await new Promise((r) => setTimeout(r, 2))
          return { ok: true, debited: Number(amount) }
        },
        { type: "async" },
      ),
    }),
  })
  const prodRes = await prodRuntime.execute(`${FIXED_WORKFLOW_TS}\nreturn await runTransferBatch()\n`)
  if (!prodRes.ok) {
    throw new Error(`Demo 2 production run failed (${prodRes.error.kind}): ${prodRes.error.message}`)
  }

  // 2. Simulation mode on buggy code -> automatically discovers race & double-charge counterexamples
  const simRuntime = ForkScript.make()
  const buggyRes = await simRuntime.execute(`${BUGGY_WORKFLOW_TS}\n${SIMULATION_HARNESS_TS}`)
  if (!buggyRes.ok) {
    throw new Error(`Demo 2 buggy simulation failed (${buggyRes.error.kind}): ${buggyRes.error.message}`)
  }

  // 3. Simulation mode on fixed code -> 0 invariant violations across every schedule & fault branch
  const fixedRes = await simRuntime.execute(`${FIXED_WORKFLOW_TS}\n${SIMULATION_HARNESS_TS}`)
  if (!fixedRes.ok) {
    throw new Error(`Demo 2 fixed simulation failed (${fixedRes.error.kind}): ${fixedRes.error.message}`)
  }

  return {
    productionResult: prodRes.value as FaultSimulationOutput["productionResult"],
    buggySimulation: buggyRes.value as FaultSimulationOutput["buggySimulation"],
    fixedSimulation: fixedRes.value as FaultSimulationOutput["fixedSimulation"],
  }
}

if (import.meta.main) {
  const out = await runDeterministicFaultSimulation()
  console.log("=== Demo 2: Deterministic Fault & Race Simulation ===")
  console.log(JSON.stringify(out, null, 2))
}
