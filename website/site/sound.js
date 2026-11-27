// Tactile Web Audio micro-sound synthesizer (crisp paper, stamps, chimes, trapdoor clack).
// Respects explicit mute state; unlocks AudioContext cleanly on user gesture.

class SoundDeck {
  constructor() {
    this.enabled = false
    this.ctx = null
  }

  setEnabled(on) {
    this.enabled = Boolean(on)
    if (this.enabled) this.ensure()
  }

  ensure() {
    if (this.ctx) {
      if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {})
      return this.ctx
    }
    const AC = window.AudioContext || window.webkitAudioContext
    if (!AC) return null
    this.ctx = new AC()
    return this.ctx
  }

  play(kind) {
    if (!this.enabled) return
    const ctx = this.ensure()
    if (!ctx) return
    const now = ctx.currentTime

    if (kind === "tick") {
      // Crisp mechanical stamp / paper tap
      const osc = ctx.createOscillator()
      const g = ctx.createGain()
      osc.type = "triangle"
      osc.frequency.setValueAtTime(520, now)
      osc.frequency.exponentialRampToValueAtTime(160, now + 0.045)
      g.gain.setValueAtTime(0.08, now)
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.05)
      osc.connect(g).connect(ctx.destination)
      osc.start(now)
      osc.stop(now + 0.055)
      return
    }

    if (kind === "fork") {
      // Bright split arpeggio (3 parallel worlds fanning out)
      const freqs = [392, 493.88, 587.33]
      freqs.forEach((f, i) => {
        const osc = ctx.createOscillator()
        const g = ctx.createGain()
        osc.type = "sine"
        const t = now + i * 0.042
        osc.frequency.setValueAtTime(f, t)
        g.gain.setValueAtTime(0.001, t)
        g.gain.linearRampToValueAtTime(0.065, t + 0.015)
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.2)
        osc.connect(g).connect(ctx.destination)
        osc.start(t)
        osc.stop(t + 0.22)
      })
      return
    }

    if (kind === "abort") {
      // Playful trapdoor fwip-clack
      const osc = ctx.createOscillator()
      const g = ctx.createGain()
      osc.type = "sawtooth"
      osc.frequency.setValueAtTime(310, now)
      osc.frequency.exponentialRampToValueAtTime(95, now + 0.11)
      g.gain.setValueAtTime(0.06, now)
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.13)
      osc.connect(g).connect(ctx.destination)
      osc.start(now)
      osc.stop(now + 0.14)
      return
    }

    if (kind === "seal") {
      // Tactile cassette ker-chunk + warm bell
      const click = ctx.createOscillator()
      const cg = ctx.createGain()
      click.type = "square"
      click.frequency.setValueAtTime(190, now)
      click.frequency.exponentialRampToValueAtTime(75, now + 0.04)
      cg.gain.setValueAtTime(0.06, now)
      cg.gain.exponentialRampToValueAtTime(0.001, now + 0.045)
      click.connect(cg).connect(ctx.destination)
      click.start(now)
      click.stop(now + 0.05)

      const bell = ctx.createOscillator()
      const bg = ctx.createGain()
      bell.type = "triangle"
      bell.frequency.setValueAtTime(659.25, now + 0.04)
      bell.frequency.exponentialRampToValueAtTime(880, now + 0.18)
      bg.gain.setValueAtTime(0.06, now + 0.04)
      bg.gain.exponentialRampToValueAtTime(0.001, now + 0.26)
      bell.connect(bg).connect(ctx.destination)
      bell.start(now + 0.04)
      bell.stop(now + 0.27)
      return
    }

    if (kind === "bug") {
      // Two-tone alert buzz when race condition caught
      ;[240, 185].forEach((f, i) => {
        const osc = ctx.createOscillator()
        const g = ctx.createGain()
        osc.type = "triangle"
        const t = now + i * 0.075
        osc.frequency.setValueAtTime(f, t)
        g.gain.setValueAtTime(0.075, t)
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.1)
        osc.connect(g).connect(ctx.destination)
        osc.start(t)
        osc.stop(t + 0.11)
      })
      return
    }

    if (kind === "ok") {
      // Crisp success two-note chime
      ;[523.25, 659.25].forEach((f, i) => {
        const osc = ctx.createOscillator()
        const g = ctx.createGain()
        osc.type = "sine"
        const t = now + i * 0.055
        osc.frequency.setValueAtTime(f, t)
        g.gain.setValueAtTime(0.065, t)
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.18)
        osc.connect(g).connect(ctx.destination)
        osc.start(t)
        osc.stop(t + 0.19)
      })
    }
  }
}

export const sound = new SoundDeck()
