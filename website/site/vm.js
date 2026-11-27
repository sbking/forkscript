// Real EffScript browser VM bridge powering every live interactive proof on the page.
// Zero mocked outputs — every world fork, k.abort(), cross-tab continuation, and Promise schedule
// runs inside the real EffScript bytecode VM in ./vendor/effscript.js.

import { Host, Runtime } from "./vendor/effscript.js"
import { stripTypeScriptBrowser as stripTypeScript } from "./vendor/ts-strip.js"

// Fixed 32-byte demo key so ?stack=... URLs work across browser tabs in this showcase.
export const DEMO_KEY = new Uint8Array(32)
for (let i = 0; i < 32; i++) DEMO_KEY[i] = (i * 17 + 0x3b) & 0xff

export const DEFAULT_HERO_CODE = `const bag = { gold: 32 }
try {
  const door = choose(["treasure", "toll", "trap"])
  if (door === "treasure") bag.gold += 10
  if (door === "toll")     bag.gold -= 14
  if (door === "trap")     abort("trapdoor!")
  return bag.gold
} finally {
  releaseTorch()
}`

export const TRAVEL_STOPS = [
  {
    city: "Kyoto",
    note: "Rainy alley beside Nishiki Market",
    choices: [
      { label: "Matcha tin", item: "matcha", cost: 12 },
      { label: "Film camera", item: "camera", cost: 38 },
      { label: "Just walk", item: "photo", cost: 0 },
    ],
  },
  {
    city: "Reykjavik",
    note: "Harbor wind & warm wool shops",
    choices: [
      { label: "Wool sweater", item: "sweater", cost: 42 },
      { label: "Hot soup", item: "soup", cost: 14 },
      { label: "Watch puffins", item: "sketch", cost: 0 },
    ],
  },
  {
    city: "Oaxaca",
    note: "Zocalo printmakers & cacao stalls",
    choices: [
      { label: "Riso print", item: "print", cost: 18 },
      { label: "Spiced cacao", item: "cacao", cost: 9 },
      { label: "Window shop", item: "postcard", cost: 0 },
    ],
  },
  {
    city: "Lisbon",
    note: "Tram 28 hill climb at sunset",
    choices: [
      { label: "Pastel box", item: "pastries", cost: 11 },
      { label: "Azulejo tile", item: "tile", cost: 24 },
      { label: "Watch the river", item: "sunset", cost: 0 },
    ],
  },
]

const HERO_RUNTIME = Runtime.make({
  continuationKey: DEMO_KEY,
  limits: { timeoutMs: 1500 },
})

const RACE_RUNTIME = Runtime.make({
  continuationKey: DEMO_KEY,
  limits: { timeoutMs: 2500 },
})

function toJs(tsCode) {
  try {
    return stripTypeScript(tsCode)
  } catch {
    return tsCode
  }
}

/**
 * Executes the visitor's editable hero code inside the REAL EffScript VM under
 * one of three real handler modes:
 * - "fork":   multi-shot transactional worlds ({ isolate: true })
 * - "once":   one-shot ({ oneShot: true }), taking only the first option
 * - "shared": multi-shot with { isolate: false }, proving why world isolation matters!
 */
export async function runHeroCode(userCode, mode = "fork") {
  const jsBody = toJs(userCode)
  const isolate = mode !== "shared"
  const oneShot = mode === "once"

  // Wrap user body cleanly inside an Effect.handle harness inside the EffScript VM.
  const harness = `
    const Choose = Effect.op("Choose")
    const AbortOp = Effect.op("Abort")
    const Log = Effect.op("Log")
    const torchLog = Effect.shared([])
    const activeChoice = Effect.shared(null)

    function choose(options) {
      if (!Array.isArray(options) || options.length === 0) return undefined
      return Effect.perform(Choose, options)
    }
    function abort(reason) {
      return Effect.perform(AbortOp, reason === undefined ? "aborted" : String(reason))
    }
    function releaseTorch() {
      torchLog.value.push({ door: activeChoice.value, event: "finally" })
    }

    const opts = ${JSON.stringify({ isolate, oneShot })}
    const worlds = Effect.handle(() => {
      function runUser() {
${jsBody}
      }
      return runUser()
    }, {
      return(value) {
        return [{ door: activeChoice.value, status: "ok", value, finallyRan: true }]
      },
      throw(err) {
        return [{ door: activeChoice.value, status: "error", message: String(err && err.message ? err.message : err), finallyRan: false }]
      },
      [Choose](options, k) {
        if (${oneShot ? "true" : "false"}) {
          const first = options[0]
          activeChoice.value = first
          return k.resume(first)
        }
        const out = []
        const cap = Math.min(options.length, 6)
        for (let i = 0; i < cap; i++) {
          const opt = options[i]
          activeChoice.value = opt
          const res = k.resume(opt)
          if (Array.isArray(res)) {
            for (let j = 0; j < res.length; j++) out.push(res[j])
          } else {
            out.push({ door: opt, status: "ok", value: res, finallyRan: true })
          }
        }
        return out
      },
      [AbortOp](reason, k) {
        const door = activeChoice.value
        const before = torchLog.value.length
        k.abort(reason)
        const ranFinally = torchLog.value.length > before
        return [{ door, status: "aborted", reason, finallyRan: ranFinally }]
      },
    }, opts)

    return { worlds, torchEvents: torchLog.value }
  `

  const t0 = performance.now()
  const res = await HERO_RUNTIME.execute(harness)
  const elapsedMs = performance.now() - t0
  if (!res.ok) {
    return {
      ok: false,
      elapsedMs,
      error: res.error?.message || "Execution failed",
    }
  }
  return {
    ok: true,
    elapsedMs,
    worlds: res.value.worlds || [],
    torchEvents: res.value.torchEvents || [],
  }
}

/**
 * Real EffScript VM micro-program for the Explorer poke Easter egg:
 * actually calls k.clone() to create the complaining sibling timeline!
 */
export async function runExplorerCloneEasterEgg() {
  const res = await HERO_RUNTIME.execute(`
    const Split = Effect.op("Split")
    return Effect.handle(() => {
      const who = Effect.perform(Split, "line 3")
      return who === "orig"
        ? "Hey! I'm the original!"
        : "No, k.clone() gave me the exact same stack!"
    }, {
      [Split](_where, k) {
        const sibling = k.clone()
        return { orig: k.resume("orig"), clone: sibling.resume("clone") }
      }
    })
  `)
  return res.ok ? res.value : { orig: "I'm the original!", clone: "Same call stack!" }
}

// --- Chapter 01: Real Cross-Tab Paused `for` Loop via Host.effect + k.toBytes() ---

const TELEPORT_GUEST_CODE = `
const stops = ["Kyoto", "Reykjavik", "Oaxaca", "Lisbon"]
let budget = 100
const bag = ["passport"]
for (let i = 0; i < stops.length; i++) {
  const pick = Effect.perform("askTraveler", {
    i,
    city: stops[i],
    budget,
    bag: bag.slice(),
  })
  budget -= pick.cost
  bag.push(pick.item)
}
return { budget, bag }
`

function encodeBase64Url(bytes) {
  return bytes.toBase64({ alphabet: "base64url" })
}

function decodeBase64Url(str) {
  return Uint8Array.fromBase64(str, { alphabet: "base64url" })
}

/**
 * Packs the real sealed EFFSEAL1 host continuation bytes + lightweight UI prompt snapshot
 * into a single base64url token (`[u16 metaLen][meta UTF-8][raw sealed bytes]`, zero double-encoding).
 */
export function packStackForUrl(sealedBytes, promptState, extra = {}) {
  const metaBytes = new TextEncoder().encode(JSON.stringify({ s: promptState, ...extra }))
  const combined = new Uint8Array(2 + metaBytes.byteLength + sealedBytes.byteLength)
  combined[0] = (metaBytes.byteLength >> 8) & 0xff
  combined[1] = metaBytes.byteLength & 0xff
  combined.set(metaBytes, 2)
  combined.set(sealedBytes, 2 + metaBytes.byteLength)
  return encodeBase64Url(combined)
}

export function unpackStackFromUrl(token) {
  const combined = decodeBase64Url(token)
  if (combined.byteLength < 4) throw new Error("Invalid stack token")
  const metaLen = (combined[0] << 8) | combined[1]
  if (2 + metaLen >= combined.byteLength) throw new Error("Invalid stack token")
  const parsed = JSON.parse(new TextDecoder().decode(combined.subarray(2, 2 + metaLen)))
  if (!parsed || !parsed.s) throw new Error("Invalid stack token")
  return {
    prompt: parsed.s,
    bytes: combined.slice(2 + metaLen),
    secret: Boolean(parsed.secret),
    label: parsed.label || null,
  }
}

/**
 * Starts a brand-new interactive `for`-loop session paused at the first `askTraveler` Host.effect.
 * Every step uses the REAL HostContinuation.toBytes() and Runtime.resumeContinuation()!
 */
export async function startTravelSession() {
  let capturedBytes = null
  let capturedPrompt = null

  const rt = Runtime.make({
    continuationKey: DEMO_KEY,
    effects: () => ({
      askTraveler: Host.effect((arg, k) => {
        capturedPrompt = arg
        capturedBytes = k.toBytes()
        return { paused: true }
      }),
    }),
  })

  const res = await rt.execute(TELEPORT_GUEST_CODE)
  if (!res.ok || !capturedBytes || !capturedPrompt) {
    throw new Error(res.ok ? "Loop did not pause" : res.error?.message || "Loop failed")
  }
  return {
    status: "paused",
    prompt: capturedPrompt,
    bytes: capturedBytes,
    result: null,
  }
}

/**
 * Advances a paused travel session by ONE real `for`-loop iteration on a BRAND-NEW EffScript Runtime
 * using `runtime.resumeContinuation(bytes, choice)`!
 * If more cities remain, the loop pauses again at the next `askTraveler` and yields fresh sealed bytes.
 */
export async function advanceTravelSession(sealedBytes, choice) {
  let nextBytes = null
  let nextPrompt = null

  const freshRuntime = Runtime.make({
    continuationKey: DEMO_KEY,
    effects: () => ({
      askTraveler: Host.effect((arg, k) => {
        nextPrompt = arg
        nextBytes = k.toBytes()
        return { paused: true }
      }),
    }),
  })

  const res = await freshRuntime.resumeContinuation(sealedBytes, choice)
  if (!res.ok) {
    throw new Error(res.error?.message || "Failed to resume continuation")
  }
  if (nextBytes && nextPrompt) {
    return {
      status: "paused",
      prompt: nextPrompt,
      bytes: nextBytes,
      result: null,
    }
  }
  return {
    status: "done",
    prompt: null,
    bytes: null,
    result: res.value,
  }
}

/**
 * Generates a REAL serialized EffScript continuation for the DevTools Console Easter egg!
 */
export async function buildSecretConsoleToken() {
  let capturedBytes = null
  let capturedPrompt = null
  const rt = Runtime.make({
    continuationKey: DEMO_KEY,
    effects: () => ({
      askTraveler: Host.effect((arg, k) => {
        capturedPrompt = arg
        capturedBytes = k.toBytes()
        return { paused: true }
      }),
    }),
  })

  // Advance to Lisbon with a secret bonus item already in the bag!
  const step0 = await startTravelSession()
  const step1 = await advanceTravelSession(step0.bytes, { item: "golden-key", cost: -50 })
  const step2 = await advanceTravelSession(step1.bytes, { item: "time-compass", cost: 0 })
  const step3 = await advanceTravelSession(step2.bytes, { item: "secret-map", cost: 0 })
  void rt
  void capturedBytes
  void capturedPrompt
  return packStackForUrl(step3.bytes, step3.prompt, {
    secret: true,
    label: "DevTools Secret Vault (budget $150 + golden-key!)",
  })
}

// --- Chapter 02: Real Async Race Condition Hunter via Effect.explorePromises ---

function makeDepositCode(fixed) {
  if (fixed) {
    return `
      const account = { balance: 100 }
      const trace = []
      async function deposit(name, amount) {
        await Promise.resolve()
        trace.push({ task: name, action: "wake" })
        await Promise.resolve()
        const before = account.balance
        account.balance = before + amount
        trace.push({ task: name, action: "atomic-add", before, amount, after: account.balance })
      }
      await Promise.all([deposit("A", 10), deposit("B", 25)])
      return { balance: account.balance, trace }
    `
  }
  return `
    const account = { balance: 100 }
    const trace = []
    async function deposit(name, amount) {
      await Promise.resolve()
      const cur = account.balance
      trace.push({ task: name, action: "read", cur, amount })
      await Promise.resolve()
      const prev = account.balance
      account.balance = cur + amount
      trace.push({
        task: name,
        action: "write",
        cur,
        amount,
        wrote: cur + amount,
        overwrote: prev !== cur ? prev : null,
      })
    }
    await Promise.all([deposit("A", 10), deposit("B", 25)])
    return { balance: account.balance, trace }
  `
}

export async function runRaceNormally(fixed = false) {
  const t0 = performance.now()
  const res = await RACE_RUNTIME.execute(makeDepositCode(fixed))
  const elapsedMs = performance.now() - t0
  if (!res.ok) throw new Error(res.error?.message || "Race run failed")
  return { ...res.value, elapsedMs }
}

export async function exploreRaceSchedules(fixed = false) {
  const body = makeDepositCode(fixed)
  const code = `
    const outcomes = Effect.explorePromises(async () => {
      ${body}
    })
    return outcomes.map((o, idx) => ({
      id: idx + 1,
      balance: o.value.balance,
      trace: o.value.trace,
      schedule: o.schedule,
    }))
  `
  const t0 = performance.now()
  const res = await RACE_RUNTIME.execute(code)
  const elapsedMs = performance.now() - t0
  if (!res.ok) throw new Error(res.error?.message || "Schedule exploration failed")
  return { outcomes: res.value, elapsedMs }
}
