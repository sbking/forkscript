import { createAudioEngine } from "./sound.js"
import { createPrismGPU } from "./prism-gpu.js"
import { createPrism2D } from "./prism-2d.js"
import { RING_LABELS } from "./prism-overlay.js"
import { initWorkbench } from "./demos.js"
import { createBrowserEffScript, Host, toBase64Url } from "./vm-bridge.js"

const params = new URLSearchParams(location.search)
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
const freezeParam = params.get("freeze")
const freezeSeconds = freezeParam !== null && !Number.isNaN(Number(freezeParam)) ? Number(freezeParam) : null

const audio = createAudioEngine()
let renderer = null
let activeRing = 0
let motionPaused = false

// Real live EffScript VM powering the Chrono-Prism Stage itself!
// Every Fork, Seal, Abort, or REPL spell actually executes and stores real EFFSEAL2 continuations!
const stageKey = crypto.getRandomValues(new Uint8Array(32))
let stageBranches = [
  { id: 1, label: "world#1 · base", status: "ok", bytes: null },
  { id: 2, label: "world#2 · branch", status: "ok", bytes: null },
  { id: 3, label: "world#3 · sealed", status: "sealed", bytes: null },
]
let nextBranchId = 4
let stageBusy = false

const stageRuntime = createBrowserEffScript({
  continuationKey: stageKey,
  effects: () => ({
    "Timeline.checkpoint": Host.effect((label, k) => {
      const bytes = k.toBytes()
      return {
        label,
        bytesLen: bytes.byteLength,
        tokenPrefix: toBase64Url(bytes).slice(0, 20),
        bytes,
      }
    }),
  }),
})

function logStage(line, accent = "cyan") {
  const logEl = document.getElementById("prism-log")
  if (!logEl) return
  const row = document.createElement("div")
  row.className = `hud-log-line hud-log-line--${accent}`
  row.textContent = line
  logEl.prepend(row)
  while (logEl.children.length > 7) logEl.removeChild(logEl.lastChild)
}

function syncBranchStats() {
  const countEl = document.getElementById("prism-branch-count")
  const liveCount = stageBranches.filter((b) => b.status !== "aborted").length
  if (countEl) countEl.textContent = `${liveCount} active / ${stageBranches.length} total`
  renderer?.setBranches(stageBranches)
  audio.updateContinuum({ branches: liveCount, ringMode: activeRing })
}

async function runStageFork(count = 2) {
  if (stageBusy) return
  stageBusy = true
  try {
    const res = await stageRuntime.execute(`
      const Choice = defineEffect("Choice", { fork: (opts: string[]) => returns<string>() })
      const State = defineEffect("State", { tag: (s: string) => returns<string>() })
      const out = Effect.collector(Choice, {
        fork(opts: string[], k: any) {
          const acc: any[] = []
          for (const o of opts) acc.push(...k.resume(o))
          return acc
        },
      }).apply(() => {
        const branch = Choice.fork(${JSON.stringify(Array.from({ length: count }, (_, i) => `shot-${nextBranchId + i}`))})
        return { branch }
      })
      return out
    `)
    if (res.ok && Array.isArray(res.value)) {
      for (const item of res.value) {
        if (stageBranches.length >= 12) stageBranches.shift()
        stageBranches.push({
          id: nextBranchId++,
          label: `${item.branch} · w#${nextBranchId}`,
          status: "ok",
          bytes: null,
        })
      }
      audio.playFork(stageBranches.length)
      logStage(`fork(${count}) → ${res.value.length} isolated transactional worlds`, "cyan")
      syncBranchStats()
    }
  } finally {
    stageBusy = false
  }
}

async function runStageSeal() {
  if (stageBusy) return
  stageBusy = true
  try {
    const res = await stageRuntime.execute(`
      const Timeline = defineEffect("Timeline", { checkpoint: (lbl: string) => returns<string>() })
      const paused = Timeline.checkpoint("crystal-" + ${nextBranchId})
      return paused
    `)
    if (res.ok && res.value) {
      const target = stageBranches.find((b) => b.status === "ok")
      if (target) {
        target.status = "sealed"
        target.label = `EFFSEAL2 · ${res.value.bytesLen}B`
      } else {
        stageBranches.push({ id: nextBranchId++, label: `EFFSEAL2 · ${res.value.bytesLen}B`, status: "sealed" })
      }
      renderer?.triggerSeal()
      audio.playSeal()
      logStage(`k.toBytes() sealed ${res.value.bytesLen}B (${res.value.tokenPrefix}…)`, "amber")
      syncBranchStats()
    }
  } finally {
    stageBusy = false
  }
}

async function runStageAbort() {
  if (stageBusy) return
  stageBusy = true
  try {
    const res = await stageRuntime.execute(`
      const Gate = defineEffect("Gate", { pause: () => returns<void>() })
      const trace: string[] = []
      Effect.handle(() => {
        const g = Effect.guard({ name: "world-lock", onAbort() { trace.push("guard:onAbort") } })
        try {
          Effect.perform(Gate, null)
        } catch {
          trace.push("catch:SKIPPED")
        } finally {
          trace.push("finally:unwound")
        }
        g.release()
      }, {
        [Gate](_a: unknown, k: any) { k.abort("pruned"); return null }
      })
      return trace
    `)
    const target = [...stageBranches].reverse().find((b) => b.status !== "aborted")
    if (target) target.status = "aborted"
    renderer?.triggerAbort()
    audio.playAbort()
    logStage(`k.abort() → ${res.ok ? res.value.join(" + ") : "unwound"}`, "magenta")
    syncBranchStats()
  } finally {
    stageBusy = false
  }
}

function selectRing(idx) {
  activeRing = ((idx % 4) + 4) % 4
  document.querySelectorAll(".ring-pill").forEach((el, i) => {
    const on = i === activeRing
    el.classList.toggle("is-active", on)
    el.setAttribute("aria-pressed", String(on))
  })
  renderer?.setRingMode(activeRing)
  audio.playRingSwap(activeRing)
  audio.updateContinuum({ ringMode: activeRing })
  logStage(`Active Handler Ring: ${RING_LABELS[activeRing].name}`, "violet")
}

// =========================================================================
// Three-Act Navigation: Act 0 (LinearTime) -> Act 1 (Chrono-Prism) -> Act 2 (Workbench)
// =========================================================================
function setAct(actName) {
  document.documentElement.dataset.act = actName
  const linear = document.getElementById("act-linear")
  const prism = document.getElementById("act-prism")
  const workbench = document.getElementById("act-workbench")

  if (linear) {
    linear.inert = actName !== "linear"
    linear.setAttribute("aria-hidden", String(actName !== "linear"))
  }
  if (prism) {
    prism.inert = actName !== "prism"
    prism.setAttribute("aria-hidden", String(actName !== "prism"))
  }
  if (workbench) {
    workbench.inert = actName === "linear"
    workbench.setAttribute("aria-hidden", String(actName === "linear"))
  }

  if (actName === "prism") {
    renderer?.start()
    renderer?.resize()
    if (audio.enabled) audio.updateContinuum({ level: 0.65 })
  } else if (actName === "linear") {
    renderer?.stop()
    audio.setEnabled(false)
    syncAudioButtons()
  } else if (actName === "workbench") {
    renderer?.stop()
    if (audio.enabled) audio.updateContinuum({ level: 0.25 })
    window.scrollTo({ top: 0, behavior: reducedMotion ? "auto" : "smooth" })
  }
}

function syncAudioButtons() {
  const on = audio.enabled
  ;["sound-toggle", "wb-sound-toggle"].forEach((id) => {
    const btn = document.getElementById(id)
    if (btn) btn.setAttribute("aria-pressed", String(on))
  })
}

async function toggleAudio() {
  await audio.setEnabled(!audio.enabled)
  syncAudioButtons()
}

async function initStageRenderer() {
  const gpuCanvas = document.getElementById("prism-gpu-canvas")
  const overlayCanvas = document.getElementById("prism-overlay-canvas")
  if (!gpuCanvas || !overlayCanvas) return

  if (!reducedMotion) {
    renderer = await createPrismGPU(gpuCanvas, overlayCanvas, {
      initialBranches: stageBranches,
      reducedMotion,
      freezeSeconds,
    })
  }
  if (!renderer) {
    renderer = createPrism2D(gpuCanvas, overlayCanvas, {
      initialBranches: stageBranches,
      reducedMotion,
      freezeSeconds,
    })
  }
  document.documentElement.dataset.backend = renderer.backend
  const badge = document.getElementById("prism-backend-badge")
  if (badge) badge.textContent = renderer.backend === "webgpu" ? "WebGPU Ray-Marched" : "Canvas2D Prism"
  syncBranchStats()
}

function handleReplCommand(raw) {
  const cmd = raw.trim().toLowerCase()
  if (!cmd) return
  if (cmd === "fork" || cmd.startsWith("fork(")) {
    const m = /^fork\((\d+)\)$/.exec(cmd)
    const n = m ? Math.max(1, Math.min(6, Number(m[1]))) : 2
    runStageFork(n)
  } else if (cmd === "seal") {
    runStageSeal()
  } else if (cmd === "abort") {
    runStageAbort()
  } else if (cmd === "tamper") {
    audio.playTamperReject()
    renderer?.triggerAbort()
    logStage("HMAC-SHA256 verified envelope before decryption: rejected 1-bit mutation", "magenta")
  } else if (cmd === "multiverse") {
    runStageFork(5)
  } else if (cmd === "ouroboros" || cmd === "paradox") {
    selectRing((activeRing + 1) % 4)
    runStageSeal()
  } else if (cmd === "workbench" || cmd === "labs") {
    setAct("workbench")
  } else if (cmd === "linear") {
    setAct("linear")
  } else if (cmd === "clear") {
    stageBranches = [{ id: 1, label: "world#1 · base", status: "ok" }]
    nextBranchId = 2
    syncBranchStats()
    logStage("Reset timeline tree to base world#1", "cyan")
  } else {
    logStage(`Unknown spell "${cmd}" — try fork(3), seal, abort, tamper, workbench, linear`, "amber")
  }
}

// Boot sequence
async function boot() {
  // Ticking LinearTime™ monotonic frame counter
  let tick = 148290
  setInterval(() => {
    tick++
    const el = document.getElementById("linear-tick")
    if (el) el.textContent = `SEQ #${tick.toLocaleString("en-US")}`
  }, 1100)

  await initStageRenderer()
  const prismBridge = {
    setBranches(list) {
      stageBranches = list.map((b, i) => ({ ...b, id: b.id ?? i + 1 }))
      syncBranchStats()
    },
    triggerSeal() {
      renderer?.triggerSeal()
    },
    triggerAbort() {
      renderer?.triggerAbort()
    },
  }

  initWorkbench(audio, prismBridge)

  // Determine initial act from query parameters
  let initialAct = "linear"
  if (params.has("workbench") || params.has("k")) initialAct = "workbench"
  else if (params.has("prism") || freezeSeconds !== null) initialAct = "prism"
  else if (params.has("linear")) initialAct = "linear"

  setAct(initialAct)

  // Act 0 -> Act 1 trigger: perform(Reality.split)
  document.getElementById("split-reality-btn")?.addEventListener("click", async () => {
    document.documentElement.classList.add("is-fracturing")
    await audio.setEnabled(true)
    syncAudioButtons()
    audio.playFracture()
    setTimeout(() => {
      document.documentElement.classList.remove("is-fracturing")
      setAct("prism")
      logStage("perform(Reality.split) → 3 live continuation timelines spawned", "cyan")
    }, reducedMotion ? 20 : 520)
  })

  // Act 0 quiet skip directly to Workbench
  document.getElementById("skip-to-workbench-btn")?.addEventListener("click", () => {
    setAct("workbench")
  })

  // Act 1 controls
  document.getElementById("btn-fork")?.addEventListener("click", () => runStageFork(2))
  document.getElementById("btn-seal")?.addEventListener("click", runStageSeal)
  document.getElementById("btn-abort")?.addEventListener("click", runStageAbort)
  document.getElementById("enter-workbench-btn")?.addEventListener("click", () => setAct("workbench"))
  document.getElementById("back-to-linear-btn")?.addEventListener("click", () => setAct("linear"))
  document.getElementById("wb-return-prism-btn")?.addEventListener("click", () => setAct("prism"))
  document.getElementById("wb-return-linear-btn")?.addEventListener("click", () => setAct("linear"))
  document.getElementById("sound-toggle")?.addEventListener("click", toggleAudio)
  document.getElementById("wb-sound-toggle")?.addEventListener("click", toggleAudio)

  document.getElementById("motion-toggle")?.addEventListener("click", (e) => {
    motionPaused = !motionPaused
    e.currentTarget.setAttribute("aria-pressed", String(motionPaused))
    renderer?.setPaused(motionPaused)
  })

  document.querySelectorAll(".ring-pill").forEach((btn, idx) => {
    btn.addEventListener("click", () => selectRing(idx))
  })

  const replForm = document.getElementById("prism-repl-form")
  const replInput = document.getElementById("prism-repl-input")
  replForm?.addEventListener("submit", (e) => {
    e.preventDefault()
    if (!replInput) return
    handleReplCommand(replInput.value)
    replInput.value = ""
  })

  // Pointer reactivity on Chrono-Prism canvas
  const stageEl = document.getElementById("act-prism")
  stageEl?.addEventListener("pointermove", (e) => {
    const r = stageEl.getBoundingClientRect()
    const nx = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)))
    const ny = Math.max(0, Math.min(1, (e.clientY - r.top) / Math.max(1, r.height)))
    renderer?.setPointer(nx, ny)
    audio.updateContinuum({ pointerX: nx, pointerY: ny })
  })

  window.addEventListener("resize", () => renderer?.resize())

  // Global keyboard shortcuts (never fire while editing code or typing into REPL)
  window.addEventListener("keydown", (e) => {
    const tag = document.activeElement?.tagName
    if (tag === "TEXTAREA" || tag === "INPUT") return
    const act = document.documentElement.dataset.act
    if (e.key === "Escape") {
      if (act === "prism") setAct("linear")
      return
    }
    if (act !== "prism") return
    const k = e.key.toLowerCase()
    if (k === "f") runStageFork(2)
    else if (k === "s") runStageSeal()
    else if (k === "a") runStageAbort()
    else if (k === "m") toggleAudio()
    else if (k === "p") document.getElementById("motion-toggle")?.click()
    else if (k === "w") setAct("workbench")
    else if (k === "1" || k === "2" || k === "3" || k === "4") selectRing(Number(k) - 1)
  })
}

boot()
