/**
 * Flagship Demo 4: SMC Particle Filtering & Attenuated Sub-Agent Capability Sandbox
 *
 * Demonstrates:
 *  - Sequential Monte Carlo (SMC) particle filtering over straight-line generative robot model
 *    using `k.clone()`, multi-shot `k.resume()`, and `k.abort()` particle pruning
 *  - Unforgeable lexical capabilities (`defineEffect(..., { lexical: true })`) that cannot be
 *    forged by `Effect.named(...)`, duplicate `defineEffect(..., { lexical: true })`, or `Effect.wildcard`
 *  - Linear `ResourceGuard` (`oneShotOnly: true`, `allowSerialize: false`, `onAbort`) enforcing
 *    affine/linear discipline and unwinding `finally` blocks cleanly on `k.abort()`
 */

import { ForkScript } from "../src/index.js"

export const SMC_PARTICLE_FILTER_TS = `
const Prob = defineEffect("Prob", {
  sampleStep: (mean: number, spread: number, particleIdx: number) => returns<number>(),
  observe: (likelihood: number) => returns<void>(),
})

interface ParticleEstimate {
  readonly posteriorMean: number
  readonly trueFinalPosition: number
  readonly error: number
  readonly steps: number
  readonly resamples: number
  readonly finalParticles: number
  readonly effectiveSampleSize: number
  readonly stepHistory: Array<{ step: number; obs: number; est: number; ess: number }>
}

// Straight-line generative robot trajectory model with ordinary mutable local variables
function trackRobot(observations: number[]): { pos: number; trajectory: number[] } {
  let pos = 0
  const trajectory: number[] = []
  for (let t = 0; t < observations.length; t++) {
    // Motion model: velocity ~ +2.0 units/step with process noise
    const delta = Prob.sampleStep(2.0, 0.85, t)
    pos += delta
    trajectory.push(Math.round(pos * 100) / 100)
    // Measurement likelihood: Gaussian kernel around sensor reading
    const diff = pos - observations[t]
    const likelihood = Math.exp(-0.5 * (diff * diff) / 0.64)
    Prob.observe(likelihood)
  }
  return { pos, trajectory }
}

// ~40-line Sequential Monte Carlo (SMC) particle filter with systematic resampling!
function runSmc(observations: number[], numParticles: number, trueFinalPosition: number): ParticleEstimate {
  // Deterministic PRNG inside guest code for reproducible particle noise
  let seed = 0x9e3779b9
  function nextUniform(): number {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 4294967296
  }
  function sampleNoise(mean: number, spread: number): number {
    // Centered triangular noise over [-spread, +spread]
    return mean + (nextUniform() - nextUniform()) * spread
  }

  type SuspendedParticle =
    | { done: true; value: { pos: number; trajectory: number[] }; weight: number }
    | { done: false; k: any; weight: number }

  function spawnParticle(w: number): SuspendedParticle {
    return Effect.handle(
      () => ({ done: true as const, value: trackRobot(observations), weight: w }),
      {
        [Prob.$ops.sampleStep](rawArg: any, k: any) {
          const [mean, spread] = rawArg.$effTuple ? rawArg.args : [rawArg, 1]
          return k.resume(sampleNoise(mean, spread))
        },
        [Prob.$ops.observe](rawArg: any, k: any) {
          const likelihood = rawArg.$effTuple ? rawArg.args[0] : rawArg
          return { done: false as const, k, weight: w * Math.max(likelihood, 1e-6) }
        },
      },
    )
  }

  let particles: SuspendedParticle[] = []
  for (let i = 0; i < numParticles; i++) particles.push(spawnParticle(1 / numParticles))

  let resamples = 0
  let lastEss = numParticles
  const stepHistory: Array<{ step: number; obs: number; est: number; ess: number }> = []

  for (let step = 0; step < observations.length; step++) {
    const totalW = particles.reduce((acc, p) => acc + p.weight, 0)
    const norm = particles.map((p) => ({ ...p, weight: p.weight / totalW }))
    const sumSq = norm.reduce((acc, p) => acc + p.weight * p.weight, 0)
    const ess = Math.round((1 / sumSq) * 100) / 100
    lastEss = ess

    // Systematic resampling: clone high-weight continuations, abort pruned ones!
    resamples++
    const stepSize = 1 / numParticles
    const startU = nextUniform() * stepSize
    const nextGen: SuspendedParticle[] = []
    let cdf = norm[0].weight
    let idx = 0
    const keepCounts = new Array(numParticles).fill(0)

    for (let m = 0; m < numParticles; m++) {
      const target = startU + m * stepSize
      while (target > cdf && idx < numParticles - 1) {
        idx++
        cdf += norm[idx].weight
      }
      keepCounts[idx]++
    }

    for (let i = 0; i < numParticles; i++) {
      const p = norm[i]
      if (p.done) continue
      const copies = keepCounts[i]
      if (copies === 0) {
        p.k.abort("resampled-out")
      } else {
        for (let c = 0; c < copies; c++) {
          const branch = c === copies - 1 ? p.k : p.k.clone()
          nextGen.push(branch.resume(undefined))
        }
      }
    }

    // Track intermediate weighted estimate from observations & ess
    const activeVals = nextGen.map((g: any) => (g.done ? g.value.pos : observations[step]))
    const est = Math.round((activeVals.reduce((a: number, b: number) => a + b, 0) / nextGen.length) * 100) / 100
    stepHistory.push({ step: step + 1, obs: observations[step], est, ess })
    particles = nextGen
  }

  const finished = particles.filter((p): p is Extract<SuspendedParticle, { done: true }> => p.done)
  const wSum = finished.reduce((a, p) => a + p.weight, 0)
  const posteriorMean =
    Math.round(finished.reduce((a, p) => a + p.value.pos * (p.weight / wSum), 0) * 100) / 100

  return {
    posteriorMean,
    trueFinalPosition,
    error: Math.round(Math.abs(posteriorMean - trueFinalPosition) * 100) / 100,
    steps: observations.length,
    resamples,
    finalParticles: finished.length,
    effectiveSampleSize: lastEss,
    stepHistory,
  }
}

const observations = [2.1, 3.9, 6.2, 8.0, 10.1]
return runSmc(observations, 24, 10.0)
`

export const CAPABILITY_SANDBOX_TS = `
// 1. Unforgeable lexical capability issued ONLY to trusted supervisor
const Vault = defineEffect(
  "Vault",
  {
    sign: (payload: string) => returns<string>(),
  },
  { lexical: true },
)

const leakedOpPrint = String(Vault.$ops.sign)

// Untrusted sub-agent tries THREE spoofing / interception attacks:
//  (a) Re-declaring defineEffect("Vault", ..., { lexical: true })
//  (b) Performing Effect.named("Vault.sign")
//  (c) Catching all operations with [Effect.wildcard]
function runSpoofAttempt(): {
  signedByRealVault: string
  wildcardSawOther: string[]
} {
  const FakeVault = defineEffect(
    "Vault",
    { sign: (payload: string) => returns<string>() },
    { lexical: true },
  )
  const NamedVault = Effect.named("Vault.sign")
  const Audit = Effect.named("Audit.log")
  const wildcardLog: string[] = []

  const signedByRealVault = Effect.handle(
    () => {
      Effect.perform(Audit, "ping")
      // Real capability call MUST bypass FakeVault AND Effect.wildcard!
      return Vault.sign("tx-884")
    },
    {
      [FakeVault.$ops.sign](_p: any, _k: any) {
        return "FORGED_BY_FAKE_LEXICAL"
      },
      [NamedVault](_p: any, _k: any) {
        return "FORGED_BY_NAMED"
      },
      [Effect.wildcard](arg: unknown, k: any) {
        wildcardLog.push(String(arg))
        return k.resume("wildcard-ok")
      },
    },
  )

  return { signedByRealVault, wildcardSawOther: wildcardLog }
}

const spoofResult = Effect.handle(runSpoofAttempt, {
  [Vault.$ops.sign](rawArg: any, k: any) {
    const payload = rawArg.$effTuple ? rawArg.args[0] : rawArg
    return k.resume("sig_ed25519:" + payload)
  },
})

// 2. Linear ResourceGuard enforcement (oneShotOnly + allowSerialize: false + abort unwind)
const Pause = Effect.op("SandboxPause")

const linearGuardCheck = Effect.handle(
  () => {
    const tx = Effect.guard({ name: "db-tx", oneShotOnly: true, allowSerialize: false })
    const v = Effect.perform(Pause, "checkpoint")
    tx.release()
    return { status: "committed", v, released: tx.released }
  },
  {
    [Pause](_arg: unknown, k: any) {
      let serializeBlocked = ""
      try {
        k.toBytes()
      } catch (e: any) {
        serializeBlocked = e.message
      }
      const firstShot = k.resume("ok-1")
      let secondShotBlocked = ""
      try {
        k.resume("illegal-fork")
      } catch (e: any) {
        secondShotBlocked = e.message
      }
      return { serializeBlocked, firstShot, secondShotBlocked }
    },
  },
)

const unwindTrace: string[] = []
const abortCleanupOutcome = Effect.handle(
  () => {
    const guard = Effect.guard({
      name: "secret-lease",
      onAbort(reason: unknown) {
        unwindTrace.push("guard:onAbort:" + String(reason))
      },
    })
    try {
      try {
        unwindTrace.push("enter-sandbox")
        Effect.perform(Pause, "suspend")
        unwindTrace.push("SHOULD_NOT_REACH")
      } catch (_err) {
        unwindTrace.push("catch:MUST_BE_SKIPPED")
      } finally {
        unwindTrace.push("finally:inner")
      }
    } finally {
      unwindTrace.push("finally:outer")
    }
    guard.release()
    return "unreachable"
  },
  {
    [Pause](_arg: unknown, k: any) {
      k.abort("policy-violation")
      return { aborted: k.aborted }
    },
  },
)

return {
  leakedOpPrint,
  spoofResult,
  linearGuardCheck,
  abortCleanupOutcome,
  unwindTrace,
}
`

export type SmcAndSandboxOutput = {
  readonly smc: {
    readonly posteriorMean: number
    readonly trueFinalPosition: number
    readonly error: number
    readonly steps: number
    readonly resamples: number
    readonly finalParticles: number
    readonly effectiveSampleSize: number
    readonly stepHistory: Array<{ step: number; obs: number; est: number; ess: number }>
  }
  readonly sandbox: {
    readonly leakedOpPrint: string
    readonly spoofResult: {
      readonly signedByRealVault: string
      readonly wildcardSawOther: string[]
    }
    readonly linearGuardCheck: {
      readonly serializeBlocked: string
      readonly firstShot: { status: string; v: string; released: boolean }
      readonly secondShotBlocked: string
    }
    readonly abortCleanupOutcome: { readonly aborted: boolean }
    readonly unwindTrace: string[]
  }
}

export async function runSmcAndSandbox(): Promise<SmcAndSandboxOutput> {
  const runtime = ForkScript.make()
  const smcRes = await runtime.execute(SMC_PARTICLE_FILTER_TS)
  if (!smcRes.ok) {
    throw new Error(`Demo 4 SMC failed (${smcRes.error.kind}): ${smcRes.error.message}`)
  }

  const sandboxRes = await runtime.execute(CAPABILITY_SANDBOX_TS)
  if (!sandboxRes.ok) {
    throw new Error(`Demo 4 Sandbox failed (${sandboxRes.error.kind}): ${sandboxRes.error.message}`)
  }

  return {
    smc: smcRes.value as SmcAndSandboxOutput["smc"],
    sandbox: sandboxRes.value as SmcAndSandboxOutput["sandbox"],
  }
}

if (import.meta.main) {
  const out = await runSmcAndSandbox()
  console.log("=== Demo 4: SMC Particle Filtering & Capability Sandbox ===")
  console.log(JSON.stringify(out, null, 2))
}
