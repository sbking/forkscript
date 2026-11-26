// Procedural Web Audio engine for EffScript Chrono-Prism and Workbench.
// Generates zero-asset crystalline synthesis, branch chimes, seal locks, and abort bursts.

export function createAudioEngine() {
  let ctx = null
  let master = null
  let workletNode = null
  let enabled = false
  let loading = null
  const pendingState = { level: 0, branches: 1, ringMode: 0, pointerX: 0.5, pointerY: 0.5 }

  async function ensureReady() {
    if (ctx) {
      if (ctx.state === "suspended") await ctx.resume().catch(() => {})
      return true
    }
    if (loading) return loading
    loading = (async () => {
      try {
        const AC = globalThis.AudioContext || globalThis.webkitAudioContext
        if (!AC) return false
        ctx = new AC()
        master = ctx.createGain()
        master.gain.value = enabled ? 0.55 : 0
        master.connect(ctx.destination)

        if (ctx.audioWorklet) {
          await ctx.audioWorklet.addModule(new URL("./prism-synth.worklet.js", import.meta.url))
          workletNode = new AudioWorkletNode(ctx, "chrono-continuum", {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
          })
          workletNode.connect(master)
          workletNode.port.postMessage(pendingState)
        }
        return true
      } catch {
        return false
      }
    })()
    return loading
  }

  function tone({ freq, type = "sine", dur = 0.4, gain = 0.14, delay = 0, pan = 0, slideTo = null }) {
    if (!enabled || !ctx || !master) return
    try {
      const t0 = ctx.currentTime + delay
      const osc = ctx.createOscillator()
      const amp = ctx.createGain()
      const panner = ctx.createStereoPanner ? ctx.createStereoPanner() : null
      osc.type = type
      osc.frequency.setValueAtTime(freq, t0)
      if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur)
      amp.gain.setValueAtTime(0.0001, t0)
      amp.gain.exponentialRampToValueAtTime(gain, t0 + 0.015)
      amp.gain.exponentialRampToValueAtTime(0.0001, t0 + dur)
      if (panner) {
        panner.pan.setValueAtTime(Math.max(-0.9, Math.min(0.9, pan)), t0)
        osc.connect(amp).connect(panner).connect(master)
      } else {
        osc.connect(amp).connect(master)
      }
      osc.start(t0)
      osc.stop(t0 + dur + 0.03)
    } catch {
      // Ignore audio scheduling errors in restricted contexts
    }
  }

  return {
    get enabled() {
      return enabled
    },
    async setEnabled(next) {
      enabled = Boolean(next)
      if (enabled) await ensureReady()
      if (ctx && master) {
        const now = ctx.currentTime
        master.gain.cancelScheduledValues(now)
        master.gain.setTargetAtTime(enabled ? 0.55 : 0, now, 0.08)
      }
      if (workletNode) {
        pendingState.level = enabled ? 0.65 : 0
        workletNode.port.postMessage(pendingState)
      }
      return enabled
    },
    updateContinuum(patch) {
      Object.assign(pendingState, patch)
      if (workletNode) workletNode.port.postMessage(pendingState)
    },
    playFracture() {
      if (!enabled) return
      tone({ freq: 82.41, slideTo: 220, type: "triangle", dur: 1.4, gain: 0.22 })
      ;[220, 329.63, 440, 622.25, 880].forEach((f, idx) => {
        tone({ freq: f, type: "sine", dur: 1.2, gain: 0.09, delay: 0.04 * idx, pan: (idx - 2) * 0.28 })
      })
    },
    playFork(depth = 1) {
      if (!enabled) return
      const scale = [293.66, 369.99, 440, 554.37, 659.25, 830.61, 987.77]
      const base = scale[depth % scale.length]
      tone({ freq: base, type: "triangle", dur: 0.36, gain: 0.12, pan: ((depth % 5) - 2) * 0.25 })
      tone({ freq: base * 1.5, type: "sine", dur: 0.48, gain: 0.07, delay: 0.03, pan: -((depth % 5) - 2) * 0.25 })
    },
    playSeal() {
      if (!enabled) return
      ;[220, 329.63, 493.88, 659.25, 987.77].forEach((f, i) => {
        tone({ freq: f, type: "sine", dur: 0.75, gain: 0.08, delay: i * 0.045, pan: (i - 2) * 0.2 })
      })
    },
    playAbort() {
      if (!enabled) return
      tone({ freq: 580, slideTo: 145, type: "sawtooth", dur: 0.24, gain: 0.09 })
      tone({ freq: 220, slideTo: 110, type: "triangle", dur: 0.34, gain: 0.12, delay: 0.05 })
    },
    playTamperReject() {
      if (!enabled) return
      tone({ freq: 138.59, type: "sawtooth", dur: 0.16, gain: 0.11 })
      tone({ freq: 146.83, type: "square", dur: 0.18, gain: 0.08, delay: 0.04 })
    },
    playRingSwap(idx = 0) {
      if (!enabled) return
      const freqs = [329.63, 392.0, 440.0, 523.25]
      tone({ freq: freqs[idx % freqs.length], type: "sine", dur: 0.3, gain: 0.1 })
    },
  }
}
