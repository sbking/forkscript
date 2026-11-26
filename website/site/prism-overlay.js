// Shared 2D overlay painter for both the WebGPU and Canvas2D Chrono-Prism renderers.
// Draws the incoming unsplit beam, internal prism refraction, bifurcating Bezier worldlines,
// pill-badged labels positioned cleanly outside the curve fan, EFFSEAL2 crystals, and abort pulses.

export const RING_LABELS = [
  { name: "OverlayFS", accent: "#38f2ff" },
  { name: "Budget", accent: "#ffbe3b" },
  { name: "BeamSearch", accent: "#a970ff" },
  { name: "DelimitedScheduler", accent: "#34f5a3" },
]

function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, r)
}

export function drawPrismOverlay(ctx, width, height, state, nowSec) {
  ctx.clearRect(0, 0, width, height)
  const cx = width * 0.5
  const cy = height * 0.49
  const minDim = Math.min(width, height)
  const prismR = minDim * 0.125
  const activeRing = RING_LABELS[((state.ringMode % RING_LABELS.length) + RING_LABELS.length) % RING_LABELS.length]

  // 1. Incoming unsplit temporal beam from left edge into the prism facet + internal refraction rays
  const entryX = cx - prismR * 0.72
  const exitX = cx + prismR * 0.68

  ctx.save()
  const beamGrad = ctx.createLinearGradient(0, cy, entryX, cy)
  beamGrad.addColorStop(0, "rgba(244, 241, 234, 0)")
  beamGrad.addColorStop(0.55, "rgba(244, 241, 234, 0.35)")
  beamGrad.addColorStop(1, "rgba(244, 241, 234, 0.92)")
  ctx.beginPath()
  ctx.moveTo(0, cy)
  ctx.lineTo(entryX, cy)
  ctx.strokeStyle = beamGrad
  ctx.lineWidth = 2.2
  ctx.stroke()

  // Entry refraction flare dot
  const entryGlow = ctx.createRadialGradient(entryX, cy, 0, entryX, cy, 14)
  entryGlow.addColorStop(0, "rgba(244, 241, 234, 0.95)")
  entryGlow.addColorStop(0.4, "rgba(56, 242, 255, 0.45)")
  entryGlow.addColorStop(1, "rgba(56, 242, 255, 0)")
  ctx.fillStyle = entryGlow
  ctx.beginPath()
  ctx.arc(entryX, cy, 14, 0, Math.PI * 2)
  ctx.fill()

  // Internal crystal dispersion threads linking entry -> core -> exit
  const internalColors = ["rgba(56, 242, 255, 0.52)", "rgba(255, 190, 59, 0.45)", "rgba(169, 112, 255, 0.45)"]
  internalColors.forEach((col, i) => {
    ctx.beginPath()
    ctx.moveTo(entryX, cy)
    ctx.lineTo(cx, cy + (i - 1) * 5)
    ctx.lineTo(exitX, cy)
    ctx.strokeStyle = col
    ctx.lineWidth = 1.2
    ctx.stroke()
  })
  ctx.restore()

  // 2. Active orbital ring callout placed cleanly above-left of the prism (never collides with worldlines)
  ctx.save()
  const badgeX = Math.max(24, cx - prismR * 1.65)
  const badgeY = Math.max(88, cy - prismR * 1.48)
  if (width >= 720) {
    ctx.font = '600 11px ui-monospace, "SFMono-Regular", Menlo, monospace'
    const labelText = `Ring ${state.ringMode + 1}: ${activeRing.name}`
    const tw = ctx.measureText(labelText).width
    roundRectPath(ctx, badgeX, badgeY - 12, tw + 24, 22, 6)
    ctx.fillStyle = "rgba(7, 8, 16, 0.78)"
    ctx.fill()
    ctx.strokeStyle = activeRing.accent
    ctx.globalAlpha = 0.55
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.globalAlpha = 1
    ctx.beginPath()
    ctx.arc(badgeX + 10, badgeY - 1, 3.2, 0, Math.PI * 2)
    ctx.fillStyle = activeRing.accent
    ctx.fill()
    ctx.fillStyle = activeRing.accent
    ctx.fillText(labelText, badgeX + 18, badgeY + 3)
  }
  ctx.restore()

  // 3. Live bifurcating continuation worldline tree fanning rightwards from exit vertex
  const branches = state.branches || []
  const count = branches.length
  const spreadH = Math.min(height * 0.54, Math.max(116, count * 42))
  const startX = exitX
  const endX = width >= 720 ? Math.min(width - 210, cx + Math.max(width * 0.21, 185)) : width - 36

  branches.forEach((b, idx) => {
    const tNorm = count <= 1 ? 0.5 : idx / (count - 1)
    const offsetY = (tNorm - 0.5) * spreadH
    const targetY = cy + offsetY + Math.sin(nowSec * 1.05 + idx * 1.25) * (state.reducedMotion ? 0 : 4.5)
    const midX1 = startX + (endX - startX) * 0.36
    const midX2 = startX + (endX - startX) * 0.72

    let color = "#38f2ff"
    if (b.status === "sealed") color = "#ffbe3b"
    else if (b.status === "aborted") color = "#ff3e8a"
    else if (b.status === "ok" || b.status === "verified") color = "#34f5a3"

    ctx.save()
    ctx.beginPath()
    ctx.moveTo(startX, cy)
    ctx.bezierCurveTo(midX1, cy + offsetY * 0.1, midX2, targetY, endX, targetY)
    ctx.strokeStyle = color
    ctx.globalAlpha = b.status === "aborted" ? 0.36 : 0.86
    ctx.lineWidth = b.status === "sealed" ? 2.3 : 1.7
    if (b.status === "aborted") ctx.setLineDash([5, 6])
    ctx.stroke()
    ctx.setLineDash([])

    // Traveling continuation pulse along non-aborted worldlines
    if (b.status !== "aborted" && !state.reducedMotion) {
      const u = (nowSec * 0.42 + idx * 0.19) % 1
      const inv = 1 - u
      const px = inv ** 3 * startX + 3 * inv ** 2 * u * midX1 + 3 * inv * u ** 2 * midX2 + u ** 3 * endX
      const py =
        inv ** 3 * cy +
        3 * inv ** 2 * u * (cy + offsetY * 0.1) +
        3 * inv * u ** 2 * targetY +
        u ** 3 * targetY
      ctx.beginPath()
      ctx.arc(px, py, 2.7, 0, Math.PI * 2)
      ctx.fillStyle = "#f4f1ea"
      ctx.globalAlpha = 0.94
      ctx.fill()
    }

    // Node glyph at worldline terminus
    ctx.globalAlpha = 1
    ctx.beginPath()
    if (b.status === "sealed") {
      ctx.moveTo(endX, targetY - 6.5)
      ctx.lineTo(endX + 6.5, targetY)
      ctx.lineTo(endX, targetY + 6.5)
      ctx.lineTo(endX - 6.5, targetY)
      ctx.closePath()
      ctx.fillStyle = "rgba(255, 190, 59, 0.28)"
      ctx.fill()
      ctx.strokeStyle = "#ffbe3b"
      ctx.lineWidth = 1.6
      ctx.stroke()
    } else if (b.status === "aborted") {
      ctx.moveTo(endX - 4.5, targetY - 4.5)
      ctx.lineTo(endX + 4.5, targetY + 4.5)
      ctx.moveTo(endX + 4.5, targetY - 4.5)
      ctx.lineTo(endX - 4.5, targetY + 4.5)
      ctx.strokeStyle = "#ff3e8a"
      ctx.lineWidth = 1.8
      ctx.stroke()
    } else {
      ctx.arc(endX, targetY, 4.2, 0, Math.PI * 2)
      ctx.fillStyle = color
      ctx.fill()
    }

    // Label pill cleanly to the RIGHT of the terminus node (never crossed by Bezier curves!)
    if (width >= 720 && idx < 11) {
      const text = b.label || `world#${b.id}`
      ctx.font = '500 11px ui-monospace, "SFMono-Regular", Menlo, monospace'
      const tw = ctx.measureText(text).width
      const pillX = endX + 12
      const pillY = targetY - 10
      const pillW = Math.min(188, tw + 14)

      roundRectPath(ctx, pillX, pillY, pillW, 20, 5)
      ctx.fillStyle = "rgba(7, 8, 16, 0.84)"
      ctx.fill()
      ctx.strokeStyle = color
      ctx.globalAlpha = b.status === "aborted" ? 0.35 : 0.45
      ctx.lineWidth = 1
      ctx.stroke()

      ctx.globalAlpha = b.status === "aborted" ? 0.72 : 0.95
      ctx.fillStyle = b.status === "aborted" ? "#ff8cb8" : "#f4f1ea"
      ctx.textAlign = "left"
      ctx.fillText(text, pillX + 7, targetY + 3.5, pillW - 14)
    }
    ctx.restore()
  })

  // 4. Abort shockwave ring
  if (state.abortPulse > 0.01) {
    const p = 1 - state.abortPulse
    const r = prismR * (0.95 + p * 2.5)
    ctx.save()
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.strokeStyle = `rgba(255, 62, 138, ${state.abortPulse * 0.75})`
    ctx.lineWidth = 2.2
    ctx.stroke()
    ctx.restore()
  }

  // 5. Seal amber crystal diamond flash
  if (state.sealPulse > 0.01) {
    const p = 1 - state.sealPulse
    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(Math.PI / 4)
    const side = prismR * (1.2 + p * 0.95)
    ctx.strokeStyle = `rgba(255, 190, 59, ${state.sealPulse * 0.82})`
    ctx.lineWidth = 2
    ctx.strokeRect(-side * 0.5, -side * 0.5, side, side)
    ctx.restore()
  }
}
