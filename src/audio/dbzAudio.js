// Procedural Web Audio API sound effects for ki charging, blasts, and transformations.
class DbzAudioEngine {
  constructor() {
    this.ctx = null
    this.muted = false
    this.lastBlastTime = 0
    this.lastSsjTime = 0
  }

  ensureContext() {
    if (!this.ctx && typeof window !== 'undefined') {
      const AudioContextConstructor = window.AudioContext || window.webkitAudioContext
      if (AudioContextConstructor) this.ctx = new AudioContextConstructor()
    }
    if (this.ctx?.state === 'suspended') {
      this.ctx.resume().catch((error) => console.error('Unable to resume audio context:', error))
    }
  }

  playChargeTick(chargePct) {
    if (this.muted) return
    this.ensureContext()
    if (!this.ctx) return
    const now = this.ctx.currentTime
    const oscillator = this.ctx.createOscillator()
    const gain = this.ctx.createGain()
    oscillator.type = 'sine'
    oscillator.frequency.setValueAtTime(160 + chargePct * 3.8, now)
    oscillator.frequency.exponentialRampToValueAtTime(220 + chargePct * 4.5, now + 0.08)
    gain.gain.setValueAtTime(0.04, now)
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.08)
    oscillator.connect(gain)
    gain.connect(this.ctx.destination)
    oscillator.start(now)
    oscillator.stop(now + 0.09)
  }

  playKamehamehaBlast() {
    if (this.muted) return
    this.ensureContext()
    if (!this.ctx) return
    const now = this.ctx.currentTime
    if (now - this.lastBlastTime < 1.2) return
    this.lastBlastTime = now
    const oscillator = this.ctx.createOscillator()
    const gain = this.ctx.createGain()
    oscillator.type = 'sawtooth'
    oscillator.frequency.setValueAtTime(140, now)
    oscillator.frequency.exponentialRampToValueAtTime(48, now + 0.95)
    gain.gain.setValueAtTime(0.22, now)
    gain.gain.exponentialRampToValueAtTime(0.001, now + 1)
    oscillator.connect(gain)
    gain.connect(this.ctx.destination)
    oscillator.start(now)
    oscillator.stop(now + 1.05)
  }

  playSuperSaiyanSurge() {
    if (this.muted) return
    this.ensureContext()
    if (!this.ctx) return
    const now = this.ctx.currentTime
    if (now - this.lastSsjTime < 2) return
    this.lastSsjTime = now
    const oscillator = this.ctx.createOscillator()
    const gain = this.ctx.createGain()
    oscillator.type = 'triangle'
    oscillator.frequency.setValueAtTime(220, now)
    oscillator.frequency.exponentialRampToValueAtTime(660, now + 0.55)
    gain.gain.setValueAtTime(0.16, now)
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.6)
    oscillator.connect(gain)
    gain.connect(this.ctx.destination)
    oscillator.start(now)
    oscillator.stop(now + 0.65)
  }
}

export const dbzAudio = new DbzAudioEngine()
