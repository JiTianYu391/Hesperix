import { clamp01, easeOut, FADE_MS, RIPPLE_MS, rippleDistance, rippleRadius } from '../animation.ts'
import type { PaintContext } from '../node.ts'
import { mix } from '../color.ts'

/** Moves a number to a target over time; reading it never schedules anything. */
export class Tween {
  private from: number
  private to: number
  private start = -Infinity
  private ms: number
  constructor(v: number, ms: number) {
    this.from = this.to = v
    this.ms = ms
  }
  get target(): number {
    return this.to
  }
  set(v: number, now: number, instant = false): void {
    if (v === this.to && !instant) return
    this.from = instant ? v : this.at(now)
    this.to = v
    this.start = now
  }
  at(now: number): number {
    return this.from + (this.to - this.from) * easeOut(clamp01((now - this.start) / this.ms))
  }
  moving(now: number): boolean {
    return now - this.start < this.ms && this.from !== this.to
  }
}

const GLINT_MS = 600

/** State of the purple frame light: spreads with the ripple, glints once, fades when switched off. */
export class Glow {
  private on = false
  private t0 = -Infinity
  private origin: { x: number; y: number } | null = null
  private fadeFrom = 0
  private glintFrom = -Infinity

  get active(): boolean {
    return this.on
  }
  /** `origin` starts the light at the ripple; without it the change is immediate. */
  enable(now: number, origin?: { x: number; y: number }): void {
    if (this.on) return
    this.on = true
    this.t0 = now
    this.origin = origin ?? null
    this.glintFrom = origin ? -1 : -Infinity
  }
  disable(now: number, animate: boolean): void {
    if (!this.on) return
    this.on = false
    this.t0 = animate ? now : -Infinity
    this.fadeFrom = 1
  }
  /** 0–1 light at a cell. */
  amount(x: number, y: number, now: number, w: number, h: number): number {
    if (!this.on) return this.fadeFrom * (1 - clamp01((now - this.t0) / FADE_MS))
    if (!this.origin || now - this.t0 >= RIPPLE_MS) return 1
    return clamp01((rippleRadius(now - this.t0, w, h, this.origin) - rippleDistance(x, y, this.origin)) / 3)
  }
  /** Paints over a finished frame of a box. */
  paintBorder(c: PaintContext): void {
    const { rect: r, buf, now, theme } = c
    const age = now - this.t0
    if (!this.on && age >= FADE_MS) return
    if (this.on && this.origin && age < RIPPLE_MS + GLINT_MS) c.animate()
    if (!this.on) c.animate()
    if (this.glintFrom === -1 && this.amount(r.x + (r.w >> 1), r.y, now, buf.width, buf.height) >= 1) this.glintFrom = now
    const glint = this.glintFrom > 0 && now - this.glintFrom < GLINT_MS ? ((now - this.glintFrom) / GLINT_MS) * (r.w + 8) - 4 : null
    if (glint !== null) c.animate()
    const cell = (x: number, y: number) => {
      if (x < 0 || y < 0 || x >= buf.width || y >= buf.height) return
      const i = y * buf.width + x
      const g = buf.ch[i]!
      // Only the frame itself; titles keep their colours.
      if (g < 128) return
      let fg = mix(theme.border, theme.supercode.border, this.amount(x, y, now, buf.width, buf.height))
      if (glint !== null) fg = mix(fg, theme.supercode.glow, clamp01(1 - Math.abs(x - r.x - glint) / 5))
      if (buf.fg[i] === theme.border || buf.fg[i] === theme.supercode.border) buf.fg[i] = fg
    }
    for (let x = r.x; x < r.x + r.w; x++) {
      cell(x, r.y)
      cell(x, r.y + r.h - 1)
    }
    for (let y = r.y + 1; y < r.y + r.h - 1; y++) {
      cell(r.x, y)
      cell(r.x + r.w - 1, y)
    }
  }
}
