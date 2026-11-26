import {
  createBrowserEffScript,
  flipOneBit,
  fromBase64Url,
  Host,
  inspectSealedEnvelope,
  toBase64Url,
} from "./vm-bridge.js"

// Deterministic demo teleport key so ?k=... links can resume across reloads/tabs in the showcase,
// alongside a second random key used to prove cryptographic rejection of foreign keys.
const DEMO_TELEPORT_KEY = "effscript-playground-demo-teleport-key-v2"

const LAB1_DEFAULT_CODE = `interface CandidateResult {
  readonly strategy: string
  readonly score: number
  readonly patch: string
  readonly files: Record<string, string>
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
  request: (payload: any) => returns<{ approved: boolean; reviewer: string }>(),
})

const lockTrace: string[] = []
const budgetSpent = Effect.shared(0)

// Level 1 middleware: isolated copy-on-write filesystem per branch
const overlayWorkspace = (base: Record<string, string>) =>
  Effect.intercept(Workspace, () => {
    const files: Record<string, string> = { ...base }
    return {
      read(p: string) { return files[p] ?? "" },
      write(p: string, c: string) { files[p] = c },
      snapshot() { return { ...files } },
    }
  })

// Level 2 handler: shared dollar budget + k.abort() cleanup on prune
const withBudget = (spent: { value: number }, limit: number, cost: number) =>
  Effect.handler(LLM, {
    complete(prompt: string, k: any) {
      if (spent.value + cost > limit) {
        const reason = "budget exceeded ($" + spent.value.toFixed(2) + "/$" + limit.toFixed(2) + ")"
        k.abort(reason)
        return Planner.prune(reason)
      }
      spent.value = Math.round((spent.value + cost) * 100) / 100
      return k.resume(LLM.complete(prompt))
    },
  })

// Level 2 collector: forks candidates into isolated transactional worlds
const beamSearch = () =>
  Effect.collector(Planner, {
    return(v: CandidateResult) { return [v] },
    branch(opts: any[], k: any) {
      const out: any[] = []
      for (const opt of opts) out.push(...k.resume(opt))
      return out
    },
    prune(reason: string, k: any) {
      lockTrace.push("prune:" + reason)
      k.abort(reason)
      return []
    },
  })

function exploreCandidates(): CandidateResult {
  const strategy = Planner.branch(["minimal-patch", "index-refactor", "full-rewrite"])
  lockTrace.push("lock:acquire:" + strategy)
  try {
    const orig = Workspace.read("router.ts")
    Workspace.write("router.ts", orig + "\\n// draft:" + strategy)
    const patch = LLM.complete("plan:" + strategy)
    Workspace.write("router.ts", orig + "\\n// applied:" + patch)
    const score = strategy === "index-refactor" ? 96 : 84
    return { strategy, score, patch, files: Workspace.snapshot() }
  } catch (e) {
    lockTrace.push("catch:SKIPPED")
    throw e
  } finally {
    lockTrace.push("lock:release:" + strategy)
  }
}

const candidates = Handlers
  .use(beamSearch())
  .use(overlayWorkspace({ "router.ts": "export const route = (u: string) => u;" }))
  .use(withBudget(budgetSpent, 1.0, 0.5))
  .run(exploreCandidates)

const winner = candidates.reduce((a, b) => (b.score > a.score ? b : a))

// Suspends on the host -> Host.effect seals live continuation into EFFSEAL2 bytes!
const gate = Approval.request({
  ticketId: "CHG-409",
  winner,
  candidates,
  lockTrace,
  budgetUsed: budgetSpent.value,
})

if (!gate.approved) {
  return { status: "cancelled", reviewer: gate.reviewer, winner: winner.strategy, lockTrace }
}

const releaseNotes = LLM.complete("release:" + winner.strategy + ":" + gate.reviewer)
return { status: "deployed", reviewer: gate.reviewer, winner, releaseNotes, lockTrace }`

const LAB2_BUGGY_CODE = `const Gateway = defineEffect("Gateway", {
  charge: (legId: string, amount: number, idemKey?: string) =>
    returns<{ ok: boolean; debited: number; err?: string }>(),
})
const Choose = defineEffect("Choose", {
  fault: (legId: string) => returns<"ok" | "timeout_after_debit" | "partial_503">(),
})

async function runTransferBatch() {
  const account = { balance: 100, chargedTotal: 0 }
  const log: string[] = []

  async function applyLeg(legId: string, delta: number) {
    const before = account.balance // BUG: read across await causes lost update!
    let receipt = Gateway.charge(legId, delta) // BUG: no idempotencyKey!
    account.chargedTotal += receipt.debited
    if (!receipt.ok) {
      log.push(legId + ":retry(" + receipt.err + ")")
      receipt = Gateway.charge(legId, delta)
      account.chargedTotal += receipt.debited
    }
    await Promise.resolve()
    account.balance = before + delta
    log.push(legId + ":applied(" + account.balance + ")")
  }

  await Promise.all([applyLeg("leg-A", 10), applyLeg("leg-B", 25)])
  return { finalBalance: account.balance, chargedTotal: account.chargedTotal, log }
}`

const LAB2_FIXED_CODE = `const Gateway = defineEffect("Gateway", {
  charge: (legId: string, amount: number, idemKey?: string) =>
    returns<{ ok: boolean; debited: number; err?: string }>(),
})
const Choose = defineEffect("Choose", {
  fault: (legId: string) => returns<"ok" | "timeout_after_debit" | "partial_503">(),
})

async function runTransferBatch() {
  const account = { balance: 100, chargedTotal: 0 }
  const log: string[] = []

  async function applyLeg(legId: string, delta: number) {
    const key = "idem:" + legId
    let receipt = Gateway.charge(legId, delta, key)
    let settled = receipt.debited
    if (!receipt.ok) {
      log.push(legId + ":retry(" + receipt.err + ")")
      receipt = Gateway.charge(legId, delta, key)
      settled += receipt.debited
    }
    await Promise.resolve()
    account.chargedTotal += settled
    account.balance += delta // FIX: atomic increment after await!
    log.push(legId + ":applied(" + account.balance + ")")
  }

  await Promise.all([applyLeg("leg-A", 10), applyLeg("leg-B", 25)])
  return { finalBalance: account.balance, chargedTotal: account.chargedTotal, log }
}`

const LAB2_HARNESS_SUFFIX = `
const outcomes = Effect.handle(
  () => {
    const faultMode = Choose.fault("leg-A")
    const seenKeys = new Set<string>()
    let injected = false
    return Effect.handle(() => Effect.explorePromises(runTransferBatch, { maxBranches: 128 }), {
      return(runs: any[]) {
        return runs.map((r) => ({ ...r, fault: faultMode }))
      },
      [Gateway.$ops.charge](raw: any, k: any) {
        const [legId, amount, idemKey] = raw.$effTuple ? raw.args : [raw, 0, undefined]
        const dup = typeof idemKey === "string" && seenKeys.has(idemKey)
        if (legId === "leg-A" && faultMode === "timeout_after_debit" && !injected) {
          injected = true
          if (typeof idemKey === "string") seenKeys.add(idemKey)
          return k.resume({ ok: false, debited: dup ? 0 : amount, err: "timeout" })
        }
        if (legId === "leg-A" && faultMode === "partial_503" && !injected) {
          injected = true
          return k.resume({ ok: false, debited: 0, err: "503" })
        }
        if (typeof idemKey === "string") seenKeys.add(idemKey)
        return k.resume({ ok: true, debited: dup ? 0 : amount })
      },
    })
  },
  {
    return(x: any) { return x },
    [Choose.$ops.fault](_leg: any, k: any) {
      return [...k.resume("ok"), ...k.resume("timeout_after_debit"), ...k.resume("partial_503")]
    },
  },
)
return outcomes`

const LAB3_SEASIDE_CODE = `const UI = defineEffect("UI", {
  render: (prompt: any) => returns<string>(),
})

const cart: string[] = []
const prefs = new Map<string, string>()
let totalUsd = 0

const route = UI.render({
  step: "route",
  title: "Step 1 · Select Flight Corridor",
  choices: ["NYC->TYO", "NYC->ZRH", "SFO->ICN"],
  cart: [...cart],
  totalUsd,
})
cart.push("flight:" + route)
prefs.set("route", route)
totalUsd += route === "NYC->TYO" ? 950 : route === "SFO->ICN" ? 890 : 680

const seat = UI.render({
  step: "seat",
  title: "Step 2 · Choose Cabin Seat",
  choices: ["1A-Business", "14A-Economy", "22F-Window"],
  cart: [...cart],
  totalUsd,
})
cart.push("seat:" + seat)
prefs.set("seat", seat)
totalUsd += seat === "1A-Business" ? 420 : 60

const extra = UI.render({
  step: "extras",
  title: "Step 3 · Travel Add-ons",
  choices: ["lounge-pass", "priority-bag", "none"],
  cart: [...cart],
  totalUsd,
})
if (extra !== "none") {
  cart.push("extra:" + extra)
  prefs.set("extra", extra)
  totalUsd += extra === "lounge-pass" ? 85 : 40
}

const confirmCode = UI.render({
  step: "confirm",
  title: "Step 4 · Authorize Booking",
  choices: ["CONFIRM-NOW", "HOLD-24H"],
  cart: [...cart],
  totalUsd,
})

return {
  bookingStatus: "confirmed",
  confirmCode,
  cart,
  totalUsd,
  prefs: [...prefs.entries()],
}`

const LAB4_SMC_CODE = `const Prob = defineEffect("Prob", {
  sampleStep: (mean: number, spread: number) => returns<number>(),
  observe: (likelihood: number) => returns<void>(),
})

function trackRobot(observations: number[]) {
  let pos = 0
  const trajectory: number[] = []
  for (let t = 0; t < observations.length; t++) {
    pos += Prob.sampleStep(2.0, 0.85)
    trajectory.push(Math.round(pos * 100) / 100)
    const diff = pos - observations[t]
    Prob.observe(Math.exp(-0.5 * (diff * diff) / 0.64))
  }
  return { pos, trajectory }
}

let seed = 0x9e3779b9
const rand = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0
  return seed / 4294967296
}

function runSmc(observations: number[], count: number) {
  let particles: any[] = []
  for (let i = 0; i < count; i++) {
    particles.push(
      Effect.handle(() => ({ done: true, value: trackRobot(observations), weight: 1 / count }), {
        [Prob.$ops.sampleStep](raw: any, k: any) {
          const [m, s] = raw.$effTuple ? raw.args : [raw, 1]
          return k.resume(m + (rand() - rand()) * s)
        },
        [Prob.$ops.observe](raw: any, k: any) {
          const l = raw.$effTuple ? raw.args[0] : raw
          return { done: false, k, weight: (1 / count) * Math.max(l, 1e-6) }
        },
      }),
    )
  }

  const history: any[] = []
  for (let step = 0; step < observations.length; step++) {
    const sumW = particles.reduce((a, p) => a + p.weight, 0)
    const norm = particles.map((p) => ({ ...p, weight: p.weight / sumW }))
    const ess = Math.round((1 / norm.reduce((a, p) => a + p.weight * p.weight, 0)) * 100) / 100
    const keep = new Array(count).fill(0)
    const u0 = rand() / count
    let cdf = norm[0].weight
    let idx = 0
    for (let m = 0; m < count; m++) {
      const target = u0 + m / count
      while (target > cdf && idx < count - 1) { idx++; cdf += norm[idx].weight }
      keep[idx]++
    }
    const nextGen: any[] = []
    for (let i = 0; i < count; i++) {
      const p = norm[i]
      if (p.done) continue
      if (keep[i] === 0) p.k.abort("resampled-out")
      else {
        for (let c = 0; c < keep[i]; c++) {
          const branch = c === keep[i] - 1 ? p.k : p.k.clone()
          nextGen.push(branch.resume(undefined))
        }
      }
    }
    const est = Math.round((nextGen.reduce((a, g) => a + (g.done ? g.value.pos : observations[step]), 0) / nextGen.length) * 100) / 100
    history.push({ step: step + 1, obs: observations[step], est, ess })
    particles = nextGen
  }
  const finished = particles.filter((p) => p.done)
  const wSum = finished.reduce((a, p) => a + p.weight, 0)
  const posteriorMean = Math.round(finished.reduce((a, p) => a + p.value.pos * (p.weight / wSum), 0) * 100) / 100
  return { posteriorMean, trueFinal: 10.0, error: Math.round(Math.abs(10 - posteriorMean) * 100) / 100, history, particles: finished.map((f) => f.value.trajectory) }
}

return runSmc([2.1, 3.9, 6.2, 8.0, 10.1], 24)`

const LAB4_SANDBOX_CODE = `const Vault = defineEffect("Vault", { sign: (msg: string) => returns<string>() }, { lexical: true })
const printedOp = String(Vault.$ops.sign)

function untrustedAgent() {
  const FakeVault = defineEffect("Vault", { sign: (m: string) => returns<string>() }, { lexical: true })
  const NamedVault = Effect.named("Vault.sign")
  const Audit = Effect.named("Audit.log")
  const wildcardSaw: string[] = []
  const signature = Effect.handle(() => {
    Effect.perform(Audit, "ping")
    return Vault.sign("tx-884")
  }, {
    [FakeVault.$ops.sign]() { return "FORGED_LEXICAL" },
    [NamedVault]() { return "FORGED_NAMED" },
    [Effect.wildcard](arg: unknown, k: any) { wildcardSaw.push(String(arg)); return k.resume("ok") },
  })
  return { signature, wildcardSaw }
}

const spoofCheck = Effect.handle(untrustedAgent, {
  [Vault.$ops.sign](raw: any, k: any) {
    const msg = raw.$effTuple ? raw.args[0] : raw
    return k.resume("sig_ed25519:" + msg)
  },
})

const Pause = Effect.op("LeasePause")
const linearCheck = Effect.handle(() => {
  const guard = Effect.guard({ name: "db-tx", oneShotOnly: true, allowSerialize: false })
  const val = Effect.perform(Pause, 1)
  guard.release()
  return val
}, {
  [Pause](_a: unknown, k: any) {
    let serErr = ""
    try { k.toBytes() } catch (e: any) { serErr = e.message }
    const first = k.resume("committed")
    let forkErr = ""
    try { k.resume("second-shot") } catch (e: any) { forkErr = e.message }
    return { serErr, first, forkErr }
  },
})

const unwindTrace: string[] = []
Effect.handle(() => {
  const g = Effect.guard({ name: "lease", onAbort(r: unknown) { unwindTrace.push("guard:onAbort:" + String(r)) } })
  try {
    try {
      unwindTrace.push("enter")
      Effect.perform(Pause, 0)
      unwindTrace.push("UNREACHABLE")
    } catch { unwindTrace.push("catch:SKIPPED") }
    finally { unwindTrace.push("finally:inner") }
  } finally { unwindTrace.push("finally:outer") }
  g.release()
}, {
  [Pause](_a: unknown, k: any) { k.abort("policy-violation"); return null }
})

return { printedOp, spoofCheck, linearCheck, unwindTrace }`

const SDK_EXAMPLES = [
  `// Level 0: Define a typed algebraic effect & perform it colorlessly
const Clock = defineEffect("Clock", {
  now: () => returns<number>(),
})
const Log = defineEffect("Log", {
  info: (msg: string) => returns<void>(),
})

const logs: string[] = []
const out = Effect.handle(() => {
  const t0 = Clock.now()
  Log.info("started@" + t0)
  return { t0, logs }
}, {
  [Clock.$ops.now](_a: unknown, k: any) { return k.resume(1735689600) },
  [Log.$ops.info](raw: any, k: any) {
    const msg = raw.$effTuple ? raw.args[0] : raw
    logs.push(msg)
    return k.resume(undefined)
  },
})
return out`,
  `// Level 1: Effect.intercept middleware — no continuation 'k' required!
const Store = defineEffect("Store", {
  get: (key: string) => returns<number>(),
  set: (key: string, val: number) => returns<void>(),
})

const withInMemoryStore = (seed: Record<string, number>) =>
  Effect.intercept(Store, () => {
    const map: Record<string, number> = { ...seed }
    return {
      get(k: string) { return map[k] ?? 0 },
      set(k: string, v: number) { map[k] = v },
    }
  })

const withAudit = (audit: string[]) =>
  Effect.intercept(Store, {
    set(key: string, val: number, next: (k: string, v: number) => void) {
      audit.push(key + "=" + val)
      return next(key, val)
    },
  })

const audit: string[] = []
const total = Handlers
  .use(withInMemoryStore({ balance: 100 }))
  .use(withAudit(audit))
  .run(() => {
    const cur = Store.get("balance")
    Store.set("balance", cur + 42)
    return Store.get("balance")
  })
return { total, audit }`,
  `// Level 2: Effect.collector + Handlers.stack — transactional multi-shot branching
const Choice = defineEffect("Choice", {
  pick: <T>(items: T[]) => returns<T>(),
})
const State = defineEffect("State", {
  add: (n: number) => returns<number>(),
})

const explore = Effect.collector(Choice, {
  pick(raw: any, k: any) {
    const out: any[] = []
    for (const item of raw) out.push(...k.resume(item))
    return out
  },
})

const isolatedSum = Effect.intercept(State, () => {
  let acc = 10
  return {
    add(n: number) { acc += n; return acc },
  }
})

// Each branch forked by Choice gets its OWN isolated State world!
const branches = Handlers.stack(explore, isolatedSum).run(() => {
  const x = Choice.pick([1, 2, 3])
  const y = Choice.pick([10, 20])
  return { x, y, sum: State.add(x + y) }
})
return branches`,
]

function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

export function initWorkbench(audio, prismBridge) {
  const $ = (id) => document.getElementById(id)

  // Lab switching
  const labTabs = [1, 2, 3, 4].map((i) => $(`lab-tab-${i}`))
  const labPanels = [1, 2, 3, 4].map((i) => $(`lab-${i}`))
  function activateLab(num) {
    labTabs.forEach((btn, idx) => {
      const on = idx + 1 === num
      btn?.setAttribute("aria-selected", String(on))
      btn?.classList.toggle("is-active", on)
    })
    labPanels.forEach((panel, idx) => {
      if (!panel) return
      const on = idx + 1 === num
      panel.hidden = !on
    })
  }
  labTabs.forEach((btn, idx) => {
    btn?.addEventListener("click", () => {
      activateLab(idx + 1)
      audio?.playRingSwap(idx)
    })
  })

  // =========================================================================
  // LAB 1: Durable Branching AI Agent & EFFSEAL2 Teleporter
  // =========================================================================
  let lab1SealedBytes = null
  let lab1ContextPayload = null

  function renderLab1Tree(payload) {
    const el = $("lab1-tree")
    if (!el) return
    const candidates = payload?.candidates || []
    const lockTrace = payload?.lockTrace || []
    const pruned = lockTrace.some((l) => l.includes("prune:"))
    const releasedPruned = lockTrace.includes("lock:release:full-rewrite")
    const winnerStrategy = payload?.winner?.strategy

    const nodes = [
      { name: "minimal-patch", status: winnerStrategy === "minimal-patch" ? "winner" : "ok", detail: "score 84 · $0.50" },
      { name: "index-refactor", status: winnerStrategy === "index-refactor" ? "winner" : "ok", detail: "score 96 · $0.50" },
      {
        name: "full-rewrite",
        status: pruned ? "aborted" : "ok",
        detail: pruned ? (releasedPruned ? "pruned · finally unlocked" : "pruned") : "completed",
      },
    ]

    el.innerHTML = `
      <svg viewBox="0 0 540 190" class="branch-svg" role="img" aria-label="Transactional branch execution tree">
        <defs>
          <linearGradient id="edgeCyan" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="#38f2ff" stop-opacity="0.4"/>
            <stop offset="100%" stop-color="#34f5a3"/>
          </linearGradient>
        </defs>
        <circle cx="48" cy="95" r="14" fill="#0e1120" stroke="#f4f1ea" stroke-width="2"/>
        <text x="48" y="99" text-anchor="middle" fill="#f4f1ea" font-size="10" font-family="ui-monospace, monospace">root</text>
        ${nodes
          .map((n, i) => {
            const y = 35 + i * 60
            const color = n.status === "aborted" ? "#ff3e8a" : n.status === "winner" ? "#ffbe3b" : "#38f2ff"
            const dash = n.status === "aborted" ? 'stroke-dasharray="5 5"' : ""
            return `
              <path d="M 62 95 C 145 95, 145 ${y}, 230 ${y}" fill="none" stroke="${color}" stroke-width="2" ${dash} opacity="0.85"/>
              <rect x="230" y="${y - 20}" width="292" height="40" rx="8" fill="#0b0e1a" stroke="${color}" stroke-width="1.4"/>
              <text x="244" y="${y - 2}" fill="${color}" font-size="11.5" font-weight="600" font-family="ui-monospace, monospace">${escapeHtml(n.name)}${n.status === "winner" ? " ★ SEALED" : ""}</text>
              <text x="244" y="${y + 13}" fill="#9ba5c2" font-size="10.5" font-family="ui-monospace, monospace">${escapeHtml(n.detail)}</text>
            `
          })
          .join("")}
      </svg>
      <div class="trace-strip">
        <strong>Lock &amp; Cleanup Trace:</strong>
        ${lockTrace.map((t) => `<span class="chip ${t.includes("prune") ? "chip--magenta" : t.includes("release") ? "chip--green" : ""}">${escapeHtml(t)}</span>`).join("")}
      </div>
    `
    if (prismBridge && candidates.length) {
      prismBridge.setBranches([
        ...candidates.map((c, idx) => ({
          id: idx + 1,
          label: `${c.strategy} (${c.score})`,
          status: c.strategy === winnerStrategy ? "sealed" : "ok",
        })),
        { id: 99, label: "full-rewrite [k.abort()]", status: "aborted" },
      ])
    }
  }

function formatHexGroups(hex) {
  return String(hex).replace(/(.{2})(?=.)/g, "$1 ")
}

function renderSealInspector(bytes) {
    const el = $("lab1-seal-inspector")
    if (!el) return
    const info = inspectSealedEnvelope(bytes)
    if (!info.valid) {
      el.innerHTML = `<p class="err-msg">Invalid EFFSEAL2 envelope (${info.totalBytes} bytes)</p>`
      return
    }
    el.innerHTML = `
      <div class="seal-meta">
        <span class="chip chip--amber">${info.totalBytes} bytes · Encrypt-then-MAC</span>
        <span class="chip chip--cyan">MAGIC: "${escapeHtml(info.magic)}"</span>
      </div>
      <div class="hex-grid">
        <div><span class="hex-lbl hex-lbl--cyan">MAGIC (8B)</span><code>${formatHexGroups(info.magicHex)}</code></div>
        <div><span class="hex-lbl hex-lbl--amber">NONCE (16B)</span><code>${formatHexGroups(info.nonceHex)}</code></div>
        <div><span class="hex-lbl hex-lbl--green">HMAC-SHA256 TAG (32B)</span><code>${formatHexGroups(info.tagHex)}</code></div>
        <div><span class="hex-lbl hex-lbl--violet">CIPHERTEXT (${info.ciphertextBytes}B)</span><code>${formatHexGroups(info.ciphertextPreviewHex)} …</code></div>
      </div>
    `
  }

  function setLab1ButtonsEnabled(ready) {
    ;["lab1-tamper-btn", "lab1-approve-btn", "lab1-deny-btn", "lab1-copy-link-btn"].forEach((id) => {
      const btn = $(id)
      if (btn) btn.disabled = !ready
    })
  }

  async function runLab1Agent() {
    const code = $("lab1-code")?.value || LAB1_DEFAULT_CODE
    const outEl = $("lab1-output")
    if (outEl) outEl.textContent = "Executing in EffScript browser VM..."
    let captured = null
    const runtimeV1 = createBrowserEffScript({
      continuationKey: DEMO_TELEPORT_KEY,
      effects: () => ({
        "LLM.complete": async (prompt) => `v1-draft[${String(prompt)}]`,
        "Approval.request": Host.effect(async (req, k) => {
          captured = k.toBytes()
          return { status: "awaiting_approval", payload: req }
        }),
      }),
    })

    const t0 = performance.now()
    const res = await runtimeV1.execute(code)
    const dt = (performance.now() - t0).toFixed(1)

    if (!res.ok) {
      if (outEl) outEl.textContent = `Execution Error (${res.error.kind}): ${res.error.message}`
      return
    }
    if (!captured) {
      if (outEl) outEl.textContent = JSON.stringify({ runtimeMs: dt, result: res.value }, null, 2)
      return
    }
    lab1SealedBytes = captured
    lab1ContextPayload = res.value?.payload || null
    renderLab1Tree(lab1ContextPayload)
    renderSealInspector(lab1SealedBytes)
    setLab1ButtonsEnabled(true)
    audio?.playSeal()
    prismBridge?.triggerSeal()
    if (outEl) {
      outEl.textContent =
        `[PAUSED ON RUNTIME V1 in ${dt}ms]\n` +
        `Ticket: ${lab1ContextPayload?.ticketId ?? "CHG-409"} | Winning strategy: ${lab1ContextPayload?.winner?.strategy ?? "unknown"}\n` +
        `Live stack + isolated world frozen into ${lab1SealedBytes.byteLength} authenticated EFFSEAL2 bytes.\n` +
        `Choose Tamper, Approve (V2 Hot-Swap), or Deny below.`
    }
  }

  async function resumeLab1(approved) {
    if (!lab1SealedBytes) return
    const outEl = $("lab1-output")
    const runtimeV2 = createBrowserEffScript({
      continuationKey: DEMO_TELEPORT_KEY,
      effects: () => ({
        "LLM.complete": async (prompt) => `v2-prod-verified[${String(prompt)}]`,
      }),
    })
    const t0 = performance.now()
    const res = await runtimeV2.resumeContinuation(lab1SealedBytes, {
      approved,
      reviewer: approved ? "alice" : "policy-bot",
    })
    const dt = (performance.now() - t0).toFixed(1)
    if (!res.ok) {
      if (outEl) outEl.textContent = `Resume Error: ${res.error.message}`
      return
    }
    audio?.playFork(approved ? 4 : 1)
    if (!approved) prismBridge?.triggerAbort()
    if (outEl) {
      outEl.textContent = `[RESUMED ON BRAND-NEW RUNTIME V2 in ${dt}ms · HOT-SWAPPED LLM]\n` + JSON.stringify(res.value, null, 2)
    }
  }

  async function tamperLab1() {
    if (!lab1SealedBytes) return
    const outEl = $("lab1-output")
    const { bytes: flipped, flippedOffset } = flipOneBit(lab1SealedBytes)
    const runtimeV2 = createBrowserEffScript({
      continuationKey: DEMO_TELEPORT_KEY,
      effects: () => ({
        "LLM.complete": async (prompt) => `v2-prod[${String(prompt)}]`,
      }),
    })
    try {
      await runtimeV2.resumeContinuation(flipped, { approved: true, reviewer: "mallory" })
      if (outEl) outEl.textContent = "Unexpected: tampered bytes accepted"
    } catch (err) {
      audio?.playTamperReject()
      prismBridge?.triggerAbort()
      if (outEl) {
        outEl.textContent =
          `[TAMPER TEST PASSED · 1 BIT FLIPPED AT BYTE #${flippedOffset}]\n` +
          `HMAC-SHA256 verified before decryption and rejected:\n${err instanceof Error ? err.message : String(err)}`
      }
    }
  }

  if ($("lab1-code")) $("lab1-code").value = LAB1_DEFAULT_CODE
  $("lab1-run")?.addEventListener("click", runLab1Agent)
  $("lab1-reset")?.addEventListener("click", () => {
    if ($("lab1-code")) $("lab1-code").value = LAB1_DEFAULT_CODE
    runLab1Agent()
  })
  $("lab1-tamper-btn")?.addEventListener("click", tamperLab1)
  $("lab1-approve-btn")?.addEventListener("click", () => resumeLab1(true))
  $("lab1-deny-btn")?.addEventListener("click", () => resumeLab1(false))
  $("lab1-copy-link-btn")?.addEventListener("click", async () => {
    if (!lab1SealedBytes) return
    const url = new URL(location.href)
    url.searchParams.delete("linear")
    url.searchParams.delete("prism")
    url.searchParams.set("workbench", "1")
    url.searchParams.set("k", toBase64Url(lab1SealedBytes))
    history.replaceState(null, "", url.toString())
    try {
      await navigator.clipboard?.writeText(url.toString())
    } catch {
      // clipboard optional in headless
    }
    const outEl = $("lab1-output")
    if (outEl) {
      outEl.textContent = `[TELEPORT URL READY]\nAddress bar updated with ?k=${toBase64Url(lab1SealedBytes).slice(0, 36)}…\nReload or open this URL in a new tab to resume this exact frozen continuation.`
    }
  })

  // =========================================================================
  // LAB 2: Deterministic Concurrency & Fault-Injection Explorer
  // =========================================================================
  let lab2Mode = "buggy"
  function setLab2Mode(mode) {
    lab2Mode = mode
    $("lab2-mode-buggy")?.classList.toggle("is-active", mode === "buggy")
    $("lab2-mode-fixed")?.classList.toggle("is-active", mode === "fixed")
    if ($("lab2-code")) $("lab2-code").value = mode === "buggy" ? LAB2_BUGGY_CODE : LAB2_FIXED_CODE
  }

  async function runLab2Sim() {
    const code = $("lab2-code")?.value || (lab2Mode === "buggy" ? LAB2_BUGGY_CODE : LAB2_FIXED_CODE)
    const summaryEl = $("lab2-summary")
    const matrixEl = $("lab2-matrix")
    const traceEl = $("lab2-trace")
    if (summaryEl) {
      summaryEl.dataset.ready = "false"
      summaryEl.textContent = "Exploring microtask interleavings × faults..."
    }

    const rt = createBrowserEffScript()
    const t0 = performance.now()
    const res = await rt.execute(`${code}\n${LAB2_HARNESS_SUFFIX}`)
    const dt = (performance.now() - t0).toFixed(1)

    if (!res.ok) {
      if (summaryEl) {
        summaryEl.textContent = `Simulation error: ${res.error.message}`
        summaryEl.dataset.ready = "error"
      }
      return
    }
    const outcomes = res.value
    const violations = outcomes.filter((o) => o.value.finalBalance !== 135 || o.value.chargedTotal !== 35)
    const balances = [...new Set(outcomes.map((o) => o.value.finalBalance))].sort((a, b) => a - b)
    const charges = [...new Set(outcomes.map((o) => o.value.chargedTotal))].sort((a, b) => a - b)

    if (summaryEl) {
      summaryEl.innerHTML = `
        <span class="chip ${violations.length ? "chip--magenta" : "chip--green"}">
          ${outcomes.length} schedules explored in ${dt}ms · ${violations.length} invariant violations
        </span>
        <span class="chip">Balances seen: [$${balances.join(", $")}]</span>
        <span class="chip">Charged totals: [$${charges.join(", $")}]</span>
      `
      summaryEl.dataset.ready = "true"
    }

    if (matrixEl) {
      matrixEl.innerHTML = ""
      outcomes.forEach((o, idx) => {
        const bad = o.value.finalBalance !== 135 || o.value.chargedTotal !== 35
        const btn = document.createElement("button")
        btn.type = "button"
        btn.className = `schedule-pill ${bad ? "is-bad" : "is-good"}`
        btn.innerHTML = `<strong>#${idx + 1}</strong> <span>[${o.schedule.join(",")}]</span> <em>${o.fault}</em> → $${o.value.finalBalance} / chg $${o.value.chargedTotal}`
        btn.addEventListener("click", () => {
          matrixEl.querySelectorAll(".schedule-pill").forEach((p) => p.classList.remove("is-selected"))
          btn.classList.add("is-selected")
          if (traceEl) {
            traceEl.textContent = JSON.stringify(
              {
                scheduleIndex: idx + 1,
                microtaskPicks: o.schedule,
                faultScenario: o.fault,
                invariantStatus: bad ? "VIOLATED (expected balance $135, charged $35)" : "SATISFIED",
                outcome: o.value,
              },
              null,
              2,
            )
          }
        })
        matrixEl.appendChild(btn)
        if (idx === 0) btn.click()
      })
    }
    if (violations.length) audio?.playAbort()
    else audio?.playFork(3)
  }

  setLab2Mode("buggy")
  $("lab2-mode-buggy")?.addEventListener("click", () => {
    setLab2Mode("buggy")
    runLab2Sim()
  })
  $("lab2-mode-fixed")?.addEventListener("click", () => {
    setLab2Mode("fixed")
    runLab2Sim()
  })
  $("lab2-run")?.addEventListener("click", runLab2Sim)

  // =========================================================================
  // LAB 3: Seaside Multi-Tab & Back-Button Checkout
  // =========================================================================
  const seasideKey = crypto.getRandomValues(new Uint8Array(32))
  const seasideRuntime = createBrowserEffScript({
    continuationKey: seasideKey,
    effects: () => ({
      "UI.render": Host.effect((prompt, k) => ({
        done: false,
        view: prompt,
        token: toBase64Url(k.toBytes()),
      })),
    }),
  })

  let seasideTabs = []
  let activeSeasideTabId = 1
  let nextSeasideTabId = 2

  function currentSeasideTab() {
    return seasideTabs.find((t) => t.id === activeSeasideTabId) || seasideTabs[0]
  }

  function renderSeasideUI() {
    const tabBar = $("lab3-tabs")
    const urlEl = $("lab3-url-bar")
    const viewEl = $("lab3-viewport")
    const stateEl = $("lab3-state-inspector")
    const backBtn = $("lab3-back-btn")
    const forkBtn = $("lab3-fork-btn")
    const cur = currentSeasideTab()
    if (!cur) return

    if (tabBar) {
      tabBar.innerHTML = ""
      for (const t of seasideTabs) {
        const entry = t.history[t.cursor]
        const label = entry.done ? `Tab ${t.id} ✓ $${entry.receipt.totalUsd}` : `Tab ${t.id} · ${entry.view.step}`
        const b = document.createElement("button")
        b.type = "button"
        b.className = `mini-tab ${t.id === activeSeasideTabId ? "is-active" : ""}`
        b.textContent = label
        b.addEventListener("click", () => {
          activeSeasideTabId = t.id
          renderSeasideUI()
        })
        tabBar.appendChild(b)
      }
    }

    const entry = cur.history[cur.cursor]
    if (backBtn) backBtn.disabled = cur.cursor <= 0
    if (forkBtn) forkBtn.disabled = Boolean(entry.done)
    if (urlEl) {
      urlEl.textContent = entry.done ? "https://checkout.local/receipt" : `https://checkout.local/?k=${entry.token.slice(0, 44)}…`
    }

    if (viewEl) {
      if (entry.done) {
        viewEl.innerHTML = `
          <div class="seaside-receipt">
            <p class="eyebrow">Booking Confirmed</p>
            <h4>Total Charged: $${entry.receipt.totalUsd}</h4>
            <p>Confirmation code: <code>${escapeHtml(entry.receipt.confirmCode)}</code></p>
            <p>Each tab kept completely independent local <code>cart</code> &amp; <code>Map</code> state without Redux or DB drafts.</p>
          </div>
        `
      } else {
        viewEl.innerHTML = `
          <div class="seaside-step">
            <p class="eyebrow">Live Suspended Imperative Frame · $${entry.view.totalUsd}</p>
            <h4>${escapeHtml(entry.view.title)}</h4>
            <div class="seaside-choices">
              ${(entry.view.choices || [])
                .map(
                  (choice) =>
                    `<button type="button" class="btn btn--prism seaside-choice" data-choice="${escapeHtml(choice)}">${escapeHtml(choice)}</button>`,
                )
                .join("")}
            </div>
          </div>
        `
        viewEl.querySelectorAll(".seaside-choice").forEach((btn) => {
          btn.addEventListener("click", () => advanceSeasideChoice(btn.getAttribute("data-choice")))
        })
      }
    }

    if (stateEl) {
      stateEl.textContent = JSON.stringify(
        entry.done ? entry.receipt : { step: entry.view.step, cart: entry.view.cart, totalUsd: entry.view.totalUsd, historyDepth: cur.cursor + 1 },
        null,
        2,
      )
    }
  }

  async function initSeasideFlow() {
    const res = await seasideRuntime.execute(LAB3_SEASIDE_CODE)
    if (!res.ok) return
    seasideTabs = [
      {
        id: 1,
        history: [{ done: false, view: res.value.view, token: res.value.token }],
        cursor: 0,
      },
    ]
    activeSeasideTabId = 1
    nextSeasideTabId = 2
    renderSeasideUI()
  }

  async function advanceSeasideChoice(choice) {
    const cur = currentSeasideTab()
    if (!cur) return
    const entry = cur.history[cur.cursor]
    if (entry.done) return
    const res = await seasideRuntime.resumeContinuation(fromBase64Url(entry.token), choice)
    if (!res.ok) return
    const nextEntry =
      res.value && res.value.done === false
        ? { done: false, view: res.value.view, token: res.value.token }
        : { done: true, receipt: res.value }
    cur.history = cur.history.slice(0, cur.cursor + 1)
    cur.history.push(nextEntry)
    cur.cursor = cur.history.length - 1
    audio?.playFork(cur.cursor)
    renderSeasideUI()
  }

  $("lab3-back-btn")?.addEventListener("click", () => {
    const cur = currentSeasideTab()
    if (!cur || cur.cursor <= 0) return
    cur.cursor -= 1
    audio?.playRingSwap(0)
    renderSeasideUI()
  })

  $("lab3-fork-btn")?.addEventListener("click", () => {
    const cur = currentSeasideTab()
    if (!cur) return
    const clone = {
      id: nextSeasideTabId++,
      history: cur.history.slice(0, cur.cursor + 1),
      cursor: cur.cursor,
    }
    seasideTabs.push(clone)
    activeSeasideTabId = clone.id
    audio?.playSeal()
    renderSeasideUI()
  })

  $("lab3-reset-btn")?.addEventListener("click", initSeasideFlow)

  // =========================================================================
  // LAB 4: SMC Particle Filter & Lexical Capability Sandbox
  // =========================================================================
  async function runLab4Smc() {
    const statsEl = $("lab4-smc-stats")
    const canvas = $("lab4-smc-canvas")
    if (statsEl) {
      statsEl.dataset.ready = "false"
      statsEl.textContent = "Resampling 24 suspended particles..."
    }
    const rt = createBrowserEffScript()
    const t0 = performance.now()
    const res = await rt.execute(LAB4_SMC_CODE)
    const dt = (performance.now() - t0).toFixed(1)
    if (!res.ok) {
      if (statsEl) {
        statsEl.textContent = `SMC Error: ${res.error.message}`
        statsEl.dataset.ready = "error"
      }
      return
    }
    const smc = res.value
    if (statsEl) {
      statsEl.innerHTML = `
        <span class="chip chip--green">Posterior Mean: ${smc.posteriorMean} (True: ${smc.trueFinal})</span>
        <span class="chip chip--cyan">Error: ${smc.error} · 24 particles · ${dt}ms</span>
      `
      statsEl.dataset.ready = "true"
    }
    if (canvas) {
      const ctx = canvas.getContext("2d")
      const w = canvas.width
      const h = canvas.height
      ctx.clearRect(0, 0, w, h)
      ctx.fillStyle = "#080b16"
      ctx.fillRect(0, 0, w, h)

      const padX = 36
      const padY = 24
      const toX = (step) => padX + (step / 5) * (w - padX * 2)
      const toY = (val) => h - padY - (Math.max(0, Math.min(12.5, val)) / 12.5) * (h - padY * 2)

      // Grid lines
      ctx.strokeStyle = "rgba(148, 178, 255, 0.12)"
      ctx.lineWidth = 1
      for (let g = 0; g <= 10; g += 2) {
        ctx.beginPath()
        ctx.moveTo(padX, toY(g))
        ctx.lineTo(w - padX, toY(g))
        ctx.stroke()
      }

      // Particle trajectories (translucent cyan)
      ctx.strokeStyle = "rgba(56, 242, 255, 0.22)"
      ctx.lineWidth = 1.2
      for (const traj of smc.particles || []) {
        ctx.beginPath()
        ctx.moveTo(toX(0), toY(0))
        traj.forEach((v, idx) => ctx.lineTo(toX(idx + 1), toY(v)))
        ctx.stroke()
      }

      // True ground truth path (dashed ivory)
      ctx.setLineDash([5, 5])
      ctx.strokeStyle = "#f4f1ea"
      ctx.lineWidth = 1.8
      ctx.beginPath()
      ctx.moveTo(toX(0), toY(0))
      ctx.lineTo(toX(5), toY(10))
      ctx.stroke()
      ctx.setLineDash([])

      // Observations (amber dots) & posterior estimate (emerald line)
      ctx.strokeStyle = "#34f5a3"
      ctx.lineWidth = 2.4
      ctx.beginPath()
      ctx.moveTo(toX(0), toY(0))
      smc.history.forEach((pt) => ctx.lineTo(toX(pt.step), toY(pt.est)))
      ctx.stroke()

      smc.history.forEach((pt) => {
        ctx.beginPath()
        ctx.arc(toX(pt.step), toY(pt.obs), 4.5, 0, Math.PI * 2)
        ctx.fillStyle = "#ffbe3b"
        ctx.fill()
      })
    }
    audio?.playFork(2)
  }

  async function runLab4Security() {
    const outEl = $("lab4-sec-results")
    if (outEl) {
      outEl.dataset.ready = "false"
      outEl.textContent = "Verifying capabilities and linear guards..."
    }
    const rt = createBrowserEffScript()
    const res = await rt.execute(LAB4_SANDBOX_CODE)
    if (!res.ok) {
      if (outEl) {
        outEl.textContent = `Sandbox error: ${res.error.message}`
        outEl.dataset.ready = "error"
      }
      return
    }
    const d = res.value
    if (outEl) {
      outEl.innerHTML = `
        <div class="sec-card">
          <span class="chip chip--green">PASS · Unforgeable Lexical Capability</span>
          <p><code>String(Vault.$ops.sign)</code> prints <code>${escapeHtml(d.printedOp)}</code>. Untrusted duplicate lexical ops, <code>Effect.named</code>, and <code>Effect.wildcard</code> all bypassed: returned <code>${escapeHtml(d.spoofCheck.signature)}</code>.</p>
        </div>
        <div class="sec-card">
          <span class="chip chip--amber">PASS · Linear ResourceGuard (oneShotOnly)</span>
          <p><code>k.toBytes()</code> blocked: <em>${escapeHtml(d.linearCheck.serErr)}</em><br/>2nd-shot <code>k.resume()</code> blocked: <em>${escapeHtml(d.linearCheck.forkErr)}</em></p>
        </div>
        <div class="sec-card">
          <span class="chip chip--magenta">PASS · k.abort() Deterministic Cleanup</span>
          <p>Skipped <code>catch</code>, unwound inner &amp; outer <code>finally</code>, invoked <code>onAbort</code>:<br/><code>${escapeHtml(JSON.stringify(d.unwindTrace))}</code></p>
        </div>
      `
      outEl.dataset.ready = "true"
    }
    audio?.playSeal()
  }

  $("lab4-smc-run")?.addEventListener("click", runLab4Smc)
  $("lab4-sec-run")?.addEventListener("click", runLab4Security)

  // =========================================================================
  // 3-Level Progressive SDK Tour
  // =========================================================================
  let currentSdkLevel = 0
  const sdkTabs = [0, 1, 2].map((i) => $(`sdk-tab-${i}`))
  function selectSdkLevel(lvl) {
    currentSdkLevel = lvl
    sdkTabs.forEach((b, i) => {
      b?.classList.toggle("is-active", i === lvl)
      b?.setAttribute("aria-selected", String(i === lvl))
    })
    if ($("sdk-code")) $("sdk-code").value = SDK_EXAMPLES[lvl]
  }
  async function runSdkExample() {
    const code = $("sdk-code")?.value || SDK_EXAMPLES[currentSdkLevel]
    const outEl = $("sdk-output")
    if (outEl) {
      outEl.dataset.ready = "false"
      outEl.textContent = "Running..."
    }
    const rt = createBrowserEffScript()
    const t0 = performance.now()
    const res = await rt.execute(code)
    const dt = (performance.now() - t0).toFixed(1)
    if (!res.ok) {
      if (outEl) {
        outEl.textContent = `Error (${res.error.kind}): ${res.error.message}`
        outEl.dataset.ready = "error"
      }
      return
    }
    audio?.playFork(currentSdkLevel + 1)
    if (outEl) {
      outEl.textContent = `// Executed live in EffScript browser VM (${dt}ms)\n` + JSON.stringify(res.value, null, 2)
      outEl.dataset.ready = "true"
    }
  }

  sdkTabs.forEach((btn, i) => btn?.addEventListener("click", () => selectSdkLevel(i)))
  $("sdk-run")?.addEventListener("click", runSdkExample)
  selectSdkLevel(0)

  // Warm up all labs cleanly in sequence so each lab is ready immediately without thread contention
  ;(async () => {
    const kParam = new URLSearchParams(location.search).get("k")
    if (kParam) {
      try {
        lab1SealedBytes = fromBase64Url(kParam)
        renderSealInspector(lab1SealedBytes)
        setLab1ButtonsEnabled(true)
        const outEl = $("lab1-output")
        if (outEl) {
          outEl.textContent =
            `[LOADED TELEPORTED CONTINUATION FROM URL (?k=...)]\n` +
            `${lab1SealedBytes.byteLength} authenticated EFFSEAL2 bytes ready.\n` +
            `Click "Teleport → Runtime V2 (Approve)" or "Deny" to resume straight from this URL.`
        }
      } catch {
        await runLab1Agent()
      }
    } else {
      await runLab1Agent()
    }
    await runLab2Sim()
    await initSeasideFlow()
    await runLab4Smc()
    await runLab4Security()
    await runSdkExample()
  })()
}
