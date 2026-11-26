// High-craft Canvas2D Chrono-Prism renderer (fallback for non-WebGPU browsers & reduced motion).
// Matches prism-gpu.js crystal scale, 4 concentric orbital rings, and shared overlay tree.

import { RING_LABELS, drawPrismOverlay } from "./prism-overlay.js"

function project3D(v, rx, ry, cx, cy, scale) {
  const cyA = Math.cos(ry)
  const syA = Math.sin(ry)
  const x1 = v[0] * cyA - v[2] * syA
  const z1 = v[0] * syA + v[2] * cyA

  const cxA = Math.cos(rx)
  const sxA = Math.sin(rx)
  const y2 = v[1] * cxA - z1 * sxA
  const z2 = v[1] * sxA + z1 * cxA

  const persp = 4.6 / (4.6 - z2)
  return {
    x: cx + x1 * scale * persp,
    y: cy + y2 * scale * persp,
    z: z2,
  }
}

export function createPrism2D(bgCanvas, overlayCanvas, options = {}) {
  const bgCtx = bgCanvas.getContext("2d")
  const overlayCtx = overlayCanvas.getContext("2d")
  const state = {
    pointerX: 0.5,
    pointerY: 0.5,
    ringMode: 0,
    branches: options.initialBranches ?? [],
    sealPulse: 0,
    abortPulse: 0,
    fracture: 1,
    paused: false,
    reducedMotion: Boolean(options.reducedMotion),
    freezeSeconds: options.freezeSeconds ?? null,
  }

  let rafId = 0
  let startMs = performance.now()
  let stopped = false
  let width = 1
  let height = 1
  let dpr = 1

  const OCT_VERTS = [
    [0, -1, 0],
    [1, 0, 0],
    [0, 0, 1],
    [-1, 0, 0],
    [0, 0, -1],
    [0, 1, 0],
  ]
  const OCT_FACES = [
    [0, 1, 2],
    [0, 2, 3],
    [0, 3, 4],
    [0, 4, 1],
    [5, 2, 1],
    [5, 3, 2],
    [5, 4, 3],
    [5, 1, 4],
  ]

  function resize() {
    const rect = bgCanvas.parentElement?.getBoundingClientRect()
    width = Math.max(1, Math.round(rect?.width || window.innerWidth))
    height = Math.max(1, Math.round(rect?.height || window.innerHeight))
    dpr = Math.min(window.devicePixelRatio || 1, 2)
    bgCanvas.width = Math.round(width * dpr)
    bgCanvas.height = Math.round(height * dpr)
    overlayCanvas.width = Math.round(width * dpr)
    overlayCanvas.height = Math.round(height * dpr)
    if (bgCtx) bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
    if (overlayCtx) overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }

  function renderFrame(nowMs) {
    if (stopped || !bgCtx) return
    const nowSec =
      state.freezeSeconds !== null
        ? state.freezeSeconds
        : state.reducedMotion
          ? 2.4
          : (nowMs - startMs) * 0.001

    state.sealPulse = Math.max(0, state.sealPulse * 0.93)
    state.abortPulse = Math.max(0, state.abortPulse * 0.91)

    const cx = width * 0.5
    const cy = height * 0.49
    const minDim = Math.min(width, height)
    const prismScale = minDim * 0.125
    const activeAccent = RING_LABELS[((state.ringMode % 4) + 4) % 4].accent

    // 1. Deep obsidian backdrop + ambient spectral radial wash
    bgCtx.fillStyle = "#070810"
    bgCtx.fillRect(0, 0, width, height)

    const glow = bgCtx.createRadialGradient(
      cx + (state.pointerX - 0.5) * 80,
      cy + (state.pointerY - 0.5) * 60,
      prismScale * 0.2,
      cx,
      cy,
      minDim * 0.65,
    )
    glow.addColorStop(0, "rgba(56, 242, 255, 0.2)")
    glow.addColorStop(0.38, "rgba(169, 112, 255, 0.12)")
    glow.addColorStop(0.75, "rgba(14, 17, 32, 0.35)")
    glow.addColorStop(1, "rgba(7, 8, 16, 0)")
    bgCtx.fillStyle = glow
    bgCtx.fillRect(0, 0, width, height)

    // Subtle cosmic dust
    bgCtx.fillStyle = "rgba(218, 232, 255, 0.38)"
    for (let s = 0; s < 36; s++) {
      const sx = ((s * 197.3) % 1) * width
      const sy = ((s * 431.7) % 1) * height
      bgCtx.fillRect(sx, sy, 1.4, 1.4)
    }

    // 2. Four concentric tilted orbital rings framed cleanly inside viewport
    bgCtx.save()
    for (let i = 0; i < 4; i++) {
      bgCtx.save()
      bgCtx.translate(cx, cy)
      bgCtx.rotate(-0.35 + i * 0.28 + Math.sin(nowSec * 0.2 + i) * 0.03)
      bgCtx.beginPath()
      const rx = prismScale * (1.42 + i * 0.24)
      bgCtx.ellipse(0, 0, rx, rx * 0.34, 0, 0, Math.PI * 2)
      bgCtx.strokeStyle = i === state.ringMode ? RING_LABELS[i].accent : "rgba(148, 178, 255, 0.18)"
      bgCtx.lineWidth = i === state.ringMode ? 1.8 : 1.0
      bgCtx.stroke()
      bgCtx.restore()
    }
    bgCtx.restore()

    // 3. 3D Projected Translucent Faceted Octahedral Prism
    const ry = nowSec * 0.4 + state.ringMode * 0.72 + (state.pointerX - 0.5) * 0.45
    const rx = 0.46 + Math.sin(nowSec * 0.24) * 0.12 + (state.pointerY - 0.5) * 0.3
    const proj = OCT_VERTS.map((v) => project3D(v, rx, ry, cx, cy, prismScale))

    const sortedFaces = OCT_FACES.map((face, i) => ({
      face,
      i,
      depth: (proj[face[0]].z + proj[face[1]].z + proj[face[2]].z) / 3,
    })).sort((a, b) => a.depth - b.depth)

    for (const { face, i } of sortedFaces) {
      const a = proj[face[0]]
      const b = proj[face[1]]
      const c = proj[face[2]]
      bgCtx.beginPath()
      bgCtx.moveTo(a.x, a.y)
      bgCtx.lineTo(b.x, b.y)
      bgCtx.lineTo(c.x, c.y)
      bgCtx.closePath()
      const shade = 0.1 + Math.max(0, (i % 4) * 0.035)
      bgCtx.fillStyle =
        state.sealPulse > 0.25
          ? `rgba(255, 190, 59, ${shade + state.sealPulse * 0.2})`
          : i % 2 === 0
            ? `rgba(56, 242, 255, ${shade})`
            : `rgba(169, 112, 255, ${shade})`
      bgCtx.fill()
      bgCtx.strokeStyle = state.sealPulse > 0.3 ? "#ffbe3b" : activeAccent
      bgCtx.globalAlpha = 0.78
      bgCtx.lineWidth = 1.4
      bgCtx.stroke()
      bgCtx.globalAlpha = 1
    }

    if (overlayCtx) drawPrismOverlay(overlayCtx, width, height, state, nowSec)

    if (!state.paused && state.freezeSeconds === null && !state.reducedMotion) {
      rafId = requestAnimationFrame(renderFrame)
    }
  }

  resize()
  bgCanvas.classList.add("is-live")

  return {
    backend: "canvas2d",
    start() {
      stopped = false
      cancelAnimationFrame(rafId)
      renderFrame(performance.now())
    },
    stop() {
      stopped = true
      cancelAnimationFrame(rafId)
    },
    resize() {
      resize()
      if (state.paused || state.reducedMotion || state.freezeSeconds !== null) renderFrame(performance.now())
    },
    setPaused(p) {
      state.paused = Boolean(p)
      if (!state.paused) {
        startMs = performance.now()
        renderFrame(startMs)
      }
    },
    setPointer(nx, ny) {
      state.pointerX = nx
      state.pointerY = ny
    },
    setBranches(list) {
      state.branches = list
      if (state.paused || state.reducedMotion || state.freezeSeconds !== null) renderFrame(performance.now())
    },
    setRingMode(idx) {
      state.ringMode = idx | 0
      if (state.paused || state.reducedMotion || state.freezeSeconds !== null) renderFrame(performance.now())
    },
    triggerSeal() {
      state.sealPulse = 1
      if (state.paused || state.reducedMotion) renderFrame(performance.now())
    },
    triggerAbort() {
      state.abortPulse = 1
      if (state.paused || state.reducedMotion) renderFrame(performance.now())
    },
    destroy() {
      stopped = true
      cancelAnimationFrame(rafId)
    },
  }
}
