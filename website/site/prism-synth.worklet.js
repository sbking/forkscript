// Procedural Chrono-Prism harmonic continuum synthesizer.
// Renders crystalline harmonic voices whose chord spread, shimmer, and stereo width
// react continuously to live EffScript branch count, active handler ring, and pointer state.

const LYDIAN_RATIOS = [1, 1.125, 1.25, 1.40625, 1.5, 1.6875, 1.875, 2.0, 2.25]

class ChronoContinuumProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.level = 0
    this.targetLevel = 0
    this.branches = 1
    this.ringMode = 0
    this.pointerX = 0.5
    this.pointerY = 0.5
    this.phases = new Float64Array(6)
    this.shimmerPhase = 0
    this.filterStateL = 0
    this.filterStateR = 0
    this.baseFreq = 110 // A2

    this.port.onmessage = (e) => {
      const msg = e.data
      if (!msg || typeof msg !== "object") return
      if (typeof msg.level === "number") this.targetLevel = Math.max(0, Math.min(1, msg.level))
      if (typeof msg.branches === "number") this.branches = Math.max(1, Math.min(16, msg.branches))
      if (typeof msg.ringMode === "number") this.ringMode = msg.ringMode | 0
      if (typeof msg.pointerX === "number") this.pointerX = msg.pointerX
      if (typeof msg.pointerY === "number") this.pointerY = msg.pointerY
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0]
    if (!out || out.length === 0) return true
    const chL = out[0]
    const chR = out[1] || chL
    const sr = sampleRate

    const rootTable = [110, 123.47, 98.0, 130.81]
    const root = rootTable[((this.ringMode % 4) + 4) % 4]
    this.baseFreq += (root - this.baseFreq) * 0.002

    const activeVoices = Math.min(6, 2 + Math.floor(this.branches * 0.45))
    const cutoff = 0.06 + (1 - this.pointerY) * 0.14 + Math.min(0.18, this.branches * 0.012)

    for (let i = 0; i < chL.length; i++) {
      this.level += (this.targetLevel - this.level) * 0.0008
      if (this.level < 1e-5 && this.targetLevel < 1e-5) {
        chL[i] = 0
        if (chR !== chL) chR[i] = 0
        continue
      }

      this.shimmerPhase += 0.35 / sr
      const shimmer = 0.5 + 0.5 * Math.sin(this.shimmerPhase * Math.PI * 2)
      let mixL = 0
      let mixR = 0

      for (let v = 0; v < 6; v++) {
        const ratio = LYDIAN_RATIOS[(v * 2 + this.ringMode) % LYDIAN_RATIOS.length]
        const detune = 1 + (v - 2.5) * 0.0014 * (0.5 + this.pointerX)
        const freq = this.baseFreq * ratio * detune
        this.phases[v] = (this.phases[v] + freq / sr) % 1
        const p = this.phases[v] * Math.PI * 2
        const voiceGain = v < activeVoices ? (0.16 / (1 + v * 0.35)) : 0
        const sig = (Math.sin(p) * 0.78 + Math.sin(p * 2) * 0.16 * shimmer + Math.sin(p * 3) * 0.06) * voiceGain
        const pan = 0.5 + Math.sin(v * 1.7 + this.shimmerPhase * 1.5) * 0.35
        mixL += sig * (1 - pan * 0.5)
        mixR += sig * (0.5 + pan * 0.5)
      }

      this.filterStateL += (mixL - this.filterStateL) * cutoff
      this.filterStateR += (mixR - this.filterStateR) * cutoff

      const outGain = this.level * 0.42
      chL[i] = Math.tanh(this.filterStateL * outGain)
      if (chR !== chL) chR[i] = Math.tanh(this.filterStateR * outGain)
    }

    return true
  }
}

registerProcessor("chrono-continuum", ChronoContinuumProcessor)
