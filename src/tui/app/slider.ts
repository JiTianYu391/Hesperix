import { BRAND } from '../../brand.ts'
import { L } from '../../core/i18n.ts'
import { type EffortInfo, supercodeEffort } from '../../providers/effort.ts'
import { shimmer } from '../animation.ts'
import { Attr } from '../buffer.ts'
import { gradient, mix } from '../color.ts'
import type { PaintContext } from '../node.ts'
import type { Line } from '../spans.ts'
import { paintLine } from '../spans.ts'
import { stringWidth } from '../width.ts'
import { Tween } from './glow.ts'
import { effortColor, effortSpans } from './working.ts'

export interface Stop {
  kind: 'off' | 'default' | 'level' | 'super'
  /** Value for the request: undefined means "send nothing". */
  value: string | undefined
  label: string
  isDefault: boolean
}

export function stopsFor(info: EffortInfo | undefined): Stop[] {
  const out: Stop[] = []
  if (info?.canDisable) out.push({ kind: 'off', value: 'off', label: L('关闭', 'off'), isDefault: false })
  // Without a published default the vendor decides, and nothing is sent.
  if (!info?.default) out.push({ kind: 'default', value: undefined, label: L('默认', 'default'), isDefault: true })
  for (const l of info?.levels ?? []) out.push({ kind: 'level', value: l, label: l, isDefault: l === info?.default })
  out.push({ kind: 'super', value: undefined, label: BRAND.mode.name, isDefault: false })
  return out
}

/** The one track that holds every level and, at its right end, supercode. */
export class Slider {
  readonly stops: Stop[]
  readonly info: EffortInfo | undefined
  index: number
  hover = -1
  readonly knob: Tween
  /** The ripple plays once per opening. */
  rippled = false
  private xs: number[] = []
  private track = { x: 0, y: 0, w: 1 }

  constructor(info: EffortInfo | undefined, effort: string | undefined, supercode: boolean) {
    this.info = info
    this.stops = stopsFor(info)
    const cur = supercode ? this.stops.length - 1 : this.stops.findIndex(s => s.kind !== 'super' && (effort === undefined ? s.isDefault : s.value === effort))
    this.index = Math.max(0, cur)
    this.knob = new Tween(this.index, 150)
    // Opening on supercode is no reason to celebrate again.
    if (supercode) this.rippled = true
  }
  get current(): Stop {
    return this.stops[this.index]!
  }
  get onSuper(): boolean {
    return this.current.kind === 'super'
  }
  /** What supercode would really send. */
  get actual(): string {
    return supercodeEffort(this.info) ?? L('默认强度', 'default effort')
  }
  select(i: number, now: number, animate: boolean): boolean {
    const n = Math.max(0, Math.min(this.stops.length - 1, i))
    if (n === this.index) return false
    this.index = n
    this.knob.set(n, now, !animate)
    return true
  }
  /** Stop closest to a column of the track (absolute coordinates). */
  nearest(x: number): number {
    let best = 0
    this.xs.forEach((c, i) => {
      if (Math.abs(c - x) < Math.abs(this.xs[best]! - x)) best = i
    })
    return best
  }
  /** Screen position of the supercode mark, where the ripple starts. */
  get superPoint(): { x: number; y: number } {
    return { x: this.xs.at(-1) ?? 0, y: this.track.y }
  }

  private place(x: number, w: number): { sep: number } {
    const n = this.stops.length - 1
    const right = Math.min(Math.max(16, Math.floor(w * 0.28)), 30)
    const room = w - right - 1
    const step = room / n
    this.xs = Array.from({ length: n }, (_, i) => x + Math.floor(step * (i + 0.5)))
    this.xs.push(x + w - Math.ceil(right / 2) - 1)
    return { sep: x + room }
  }

  /** Five rows: scale, track, names, note, and a blank one. */
  paint(c: PaintContext, animation: boolean): void {
    const { buf, rect: r, theme: t, now, clip } = c
    const x = r.x
    const w = Math.max(24, r.w)
    const { sep } = this.place(x, w)
    this.track = { x, y: r.y + 1, w }
    const last = this.stops.length - 1
    const a = L('更快', 'Faster')
    const b = L('更聪明', 'Smarter')
    // The scale covers supercode as well: it is the far end of "smarter".
    const bar = Math.max(0, w - stringWidth(a) - stringWidth(b) - 4)
    paintLine(buf, x, r.y, [{ text: `${a} ←${'─'.repeat(bar)}→ ${b}`, style: { fg: t.muted } }], clip)

    const k = this.knob.at(now)
    const lo = Math.floor(k)
    const kx = Math.round(this.xs[lo]! + (this.xs[Math.min(last, lo + 1)]! - this.xs[lo]!) * (k - lo))
    if (this.knob.moving(now)) c.animate()
    const purple = Math.max(0, Math.min(1, k - (last - 1)))
    const top = this.info && this.index === last - 1 && this.current.kind === 'level' && this.info.levels.length > 1
    const colorAt = (cx: number) => {
      const f = (cx - x) / Math.max(1, sep - x)
      const base = top ? gradient(t.sunset, (f + (animation ? now / 4000 : 0)) % 1) : gradient(t.dusk, Math.min(1, f))
      return purple ? mix(base, gradient(t.ripple, Math.abs(((f - (animation ? now / 2500 : 0)) % 1) + 1) % 1), purple) : base
    }
    for (let cx = x; cx < x + w; cx++) buf.setCell(cx, r.y + 1, '─', 1, { fg: cx <= kx ? colorAt(cx) : t.border }, clip)
    for (let y = 1; y <= 3; y++) buf.setCell(sep, r.y + y, '┊', 1, { fg: mix(t.border, t.supercode.border, purple) }, clip)
    this.stops.forEach((s, i) => {
      // Every level keeps its own dusk colour, also while the track is purple.
      const own = s.kind === 'level' ? effortColor(t, this.info, s.value) : s.kind === 'super' ? t.supercode.base : t.info
      buf.setCell(this.xs[i]!, r.y + 1, s.isDefault && s.kind === 'level' ? '◉' : '●', 1, { fg: i === this.hover ? t.text : this.xs[i]! <= kx ? own : t.muted }, clip)
    })
    const knobColor = this.onSuper ? t.supercode.base : this.current.kind === 'level' ? effortColor(t, this.info, this.current.value) : t.text
    buf.setCell(kx, r.y + 1, '▲', 1, { fg: knobColor, attrs: Attr.bold }, clip)

    // Names: the chosen one always, the others where they fit.
    const taken: [number, number][] = []
    const order = [this.index, last, ...this.stops.keys()].filter((v, i, l) => l.indexOf(v) === i)
    for (const i of order) {
      const s = this.stops[i]!
      const lw = stringWidth(s.label)
      const from = Math.max(x, Math.min(x + w - lw, this.xs[i]! - (lw >> 1)))
      if (taken.some(([p, q]) => from < q + 1 && from + lw + 1 > p)) continue
      taken.push([from, from + lw])
      let line: Line
      if (s.kind === 'super') {
        line = this.onSuper && animation ? shimmer(s.label, now, t.supercode.base, t.supercode.glow, 1800, Attr.bold) : [{ text: s.label, style: { fg: i === this.index ? t.supercode.base : t.muted, attrs: i === this.index ? Attr.bold : 0 } }]
        if (this.onSuper && animation) c.animate()
      } else if (i === this.index && s.kind === 'level') {
        const e = effortSpans(s.label, t, this.info, s.value, now, animation)
        line = e.line
        if (e.moving) c.animate()
      } else line = [{ text: s.label, style: { fg: i === this.index || i === this.hover ? t.text : t.muted } }]
      paintLine(buf, from, r.y + 2, line, clip)
    }
    const note = L(`${this.actual} + 多 Agent 编排`, `${this.actual} + multi-agent`)
    const room = x + w - sep - 2
    const shown = stringWidth(note) <= room ? note : this.actual
    paintLine(buf, sep + 2 + Math.max(0, (room - stringWidth(shown)) >> 1), r.y + 3, [{ text: shown, style: { fg: this.onSuper ? t.supercode.base : t.faint } }], clip)
  }
}
