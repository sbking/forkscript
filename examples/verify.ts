/**
 * End-to-end verification runner for all 4 ForkScript flagship demos.
 */

import { runDurableBranchingAgent, runEffectLayerVariant } from "./01-durable-branching-agent.js"
import { runDeterministicFaultSimulation } from "./02-deterministic-fault-simulation.js"
import { runSeasideMultiTabFlow } from "./03-seaside-multitab-flow.js"
import { runSmcAndSandbox } from "./04-smc-probabilistic-and-sandbox.js"

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`)
}

async function main() {
  const startAll = performance.now()

  // 1. Durable Branching Agent + Sealed Continuations + Effect Layer variant
  const t1 = performance.now()
  const d1 = await runDurableBranchingAgent()
  const d1Fx = await runEffectLayerVariant()
  assert(d1.paused.status === "awaiting_approval", "Demo 1 paused status")
  assert(d1.paused.magic === "FRKSEAL1", "Demo 1 continuation envelope header")
  assert(d1.paused.sealedBytesLength > 100, "Demo 1 sealed byte count")
  assert(d1.security.wrongKeyRejected.includes("authentication failed"), "Demo 1 wrong-key rejection")
  assert(d1.security.tamperedBitRejected.includes("authentication failed"), "Demo 1 bit-flip rejection")
  assert(d1.approvedOutcome.status === "deployed", "Demo 1 approved resume")
  assert(d1.approvedOutcome.candidatesCount === 2, "Demo 1 pruned 3rd branch cleanly")
  assert(
    typeof d1.approvedOutcome.releaseNotes === "string" &&
      d1.approvedOutcome.releaseNotes.startsWith("v2-prod-verified["),
    "Demo 1 hot-swapped V2 LLM handler on resume",
  )
  const lockTrace = d1.approvedOutcome.lockTrace as string[]
  assert(lockTrace.includes("lock:release:full-rewrite"), "Demo 1 pruned branch finally cleanup ran")
  assert(!lockTrace.some((e) => e.includes("SHOULD_NOT_RUN")), "Demo 1 abort skipped catch")
  assert(d1.deniedOutcome.status === "cancelled", "Demo 1 counterfactual denied branch")
  assert((d1Fx.resumed as { status: string }).status === "shipped", "Demo 1 Effect TS Layer variant")
  console.log(
    `[PASS] Demo 1: Durable Branching Agent (${d1.paused.sealedBytesLength}B sealed, ${(performance.now() - t1).toFixed(1)}ms)`,
  )

  // 2. Deterministic Simulation & Exhaustive Fault Injection
  const t2 = performance.now()
  const d2 = await runDeterministicFaultSimulation()
  assert(d2.productionResult.finalBalance === 135, "Demo 2 prod finalBalance")
  assert(d2.productionResult.chargedTotal === 35, "Demo 2 prod chargedTotal")
  assert(d2.buggySimulation.violationCount > 0, "Demo 2 buggy simulation caught violations")
  assert(d2.buggySimulation.uniqueBalances.includes(110), "Demo 2 discovered 110 lost update")
  assert(d2.buggySimulation.uniqueBalances.includes(125), "Demo 2 discovered 125 lost update")
  assert(d2.buggySimulation.uniqueCharges.includes(45), "Demo 2 discovered 45 double-charge")
  assert(d2.fixedSimulation.violationCount === 0, "Demo 2 fixed simulation 0 violations")
  assert(d2.fixedSimulation.uniqueBalances.length === 1 && d2.fixedSimulation.uniqueBalances[0] === 135, "Demo 2 fixed balances invariant")
  assert(d2.fixedSimulation.uniqueCharges.length === 1 && d2.fixedSimulation.uniqueCharges[0] === 35, "Demo 2 fixed charges invariant")
  console.log(
    `[PASS] Demo 2: Deterministic Fault Sim (${d2.buggySimulation.totalExplored} buggy / ${d2.fixedSimulation.totalExplored} fixed schedules, ${(performance.now() - t2).toFixed(1)}ms)`,
  )

  // 3. Seaside Multi-Tab & Back-Button Flow
  const t3 = performance.now()
  const d3 = await runSeasideMultiTabFlow()
  assert(d3.tabAForkedOutcome.totalUsd === 1410, "Demo 3 Tab A totalUsd")
  assert(d3.tabBForkedOutcome.totalUsd === 1095, "Demo 3 Tab B isolated totalUsd")
  assert(d3.tabARewoundOutcome.totalUsd === 740, "Demo 3 Tab A rewound route totalUsd")
  assert(
    JSON.stringify(d3.tabARewoundOutcome.cart) === JSON.stringify(["flight:NYC->ZRH", "seat:14A-Economy"]),
    "Demo 3 rewound isolated cart",
  )
  assert(d3.tamperedTokenError.includes("authentication failed"), "Demo 3 tampered URL token rejected")
  console.log(
    `[PASS] Demo 3: Seaside Multi-Tab Flow (3 isolated branches, ${(performance.now() - t3).toFixed(1)}ms)`,
  )

  // 4. SMC Particle Filter & Lexical Capability Sandbox
  const t4 = performance.now()
  const d4 = await runSmcAndSandbox()
  assert(d4.smc.finalParticles === 24, "Demo 4 SMC kept 24 particles")
  assert(d4.smc.error < 1.2, `Demo 4 SMC accurate posterior (err=${d4.smc.error})`)
  assert(
    d4.sandbox.leakedOpPrint === "[object FxNamespace] | {} | " && !d4.sandbox.leakedOpPrint.includes("eff-cap"),
    "Demo 4 lexical capability redaction",
  )
  assert(d4.sandbox.spoofResult.signedByRealVault === "sig_ed25519:tx-884", "Demo 4 spoof attacks bypassed")
  assert(
    JSON.stringify(d4.sandbox.spoofResult.wildcardSawOther) === JSON.stringify(["ping"]),
    "Demo 4 wildcard saw only Audit.log",
  )
  assert(
    d4.sandbox.linearGuardCheck.serializeBlocked.includes("does not allow serialization"),
    "Demo 4 linear guard blocks serialization",
  )
  assert(
    d4.sandbox.linearGuardCheck.secondShotBlocked.includes("one-shot only"),
    "Demo 4 linear guard blocks 2nd shot",
  )
  assert(d4.sandbox.abortCleanupOutcome.aborted === true, "Demo 4 abortCleanupOutcome")
  assert(
    JSON.stringify(d4.sandbox.unwindTrace) ===
      JSON.stringify(["enter-sandbox", "finally:inner", "finally:outer", "guard:onAbort:policy-violation"]),
    "Demo 4 abort unwinds finally + skips catch + calls guard.onAbort",
  )
  console.log(
    `[PASS] Demo 4: SMC (${d4.smc.posteriorMean} vs ${d4.smc.trueFinalPosition}) & Capability Sandbox (${(performance.now() - t4).toFixed(1)}ms)`,
  )

  console.log(`\nAll 4 ForkScript flagship demos passed in ${(performance.now() - startAll).toFixed(1)}ms.`)
}

main().catch((err) => {
  console.error("[FAIL]", err)
  process.exit(1)
})
