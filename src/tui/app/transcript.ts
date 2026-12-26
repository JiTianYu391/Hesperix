import type { PaintContext } from '../node.ts'
import { type Line, paintLine } from '../spans.ts'
import { type Entry, type Rendered, renderEntry, type RenderOptions } from './entries.ts'
import { StreamFade } from './stream-fade.ts'

interface Slot {
  entry: Entry
  h: number
  /** False while `h` is only an estimate. */
  measured: boolean
  key: string
  r: Rendered | null
}

const KEEP = 600

/**
 * The scrollable conversation. Only what is on screen gets rendered; other
 * entries have an estimated height until an idle slice measures them. The
 * position is anchored to an entry, so late measurements never move the view.
 */
export class Transcript {
  private fades = new Map<Entry, StreamFade>()
  private slots: Slot[] = []
  follow = true
  private top = { i: 0, off: 0 }
  private viewH = 0
  private options: RenderOptions | null = null
  private epoch = ''
  private prefix = new Float64Array(1)
  private dirty = true
  private rendered = new Set<Slot>()
  private newSince = 0
  private measureFrom = 0
  hover: Entry | null = null
  /** Rows above the view changed by `delta`. */
  onShift: (delta: number) => void = () => {}
  onChange: () => void = () => {}

  get entries(): Entry[] {
    return this.slots.map(s => s.entry)
  }
  get length(): number {
    return this.slots.length
  }
  /** Entries that arrived while the view was scrolled up. */
  get unread(): number {
    return this.follow ? 0 : this.newSince
  }

  push<T extends Entry>(entry: T): T {
    const stream = (entry.kind === 'text' || entry.kind === 'thinking') && entry.live && this.follow
    if (stream) this.fades.set(entry, new StreamFade())
    this.slots.push({ entry, h: this.guess(entry), measured: false, key: '', r: null })
    if (!this.follow) this.newSince++
    this.measureFrom = Math.min(this.measureFrom, this.slots.length - 1)
    this.changed()
    return entry
  }
  /** Reports a change to an entry already in the list. */
  touch(entry: Entry): void {
    entry.v++
    this.changed()
  }
  remove(entry: Entry): void {
    const i = this.slots.findLastIndex(s => s.entry === entry)
    if (i < 0) return
    this.fades.delete(entry)
    this.rendered.delete(this.slots[i]!)
    this.slots.splice(i, 1)
    if (this.top.i > i) this.top.i--
    this.changed()
  }
  replace(entries: Entry[]): void {
    this.slots = entries.map(entry => ({ entry, h: this.guess(entry), measured: false, key: '', r: null }))
    this.fades.clear()
    this.rendered.clear()
    this.follow = true
    this.top = { i: 0, off: 0 }
    this.newSince = 0
    this.measureFrom = 0
    this.changed()
  }
  private changed(): void {
    this.dirty = true
    this.onChange()
  }

  private guess(e: Entry): number {
    const w = this.options?.width ?? 80
    if (e.kind === 'text' || e.kind === 'user' || e.kind === 'markdown') return 2 + Math.floor(e.text.length / w) + (e.text.match(/\n/g)?.length ?? 0)
    return e.kind === 'tool' ? 3 : 2
  }

  /** Height including the blank row above. */
  private measure(i: number): number {
    const s = this.slots[i]!
    const o = this.options
    // Before the first paint there is no width to render for.
    if (!o) return s.h
    const hover = this.hover === s.entry
    const clock = s.entry.kind === 'thinking' && s.entry.live ? Math.floor((o.now - s.entry.t0) / 1000) : ''
    const key = `${this.epoch}|${s.entry.v}|${s.entry.open}|${hover}|${clock}`
    if (s.r && s.key === key && (!s.r.live || s.entry.kind === 'thinking')) return s.h
    s.r = renderEntry(s.entry, { ...o, hover })
    s.key = key
    this.rendered.add(s)
    const h = s.r.lines.length ? s.r.lines.length + (i ? 1 : 0) : 0
    if (h !== s.h) {
      if (i < this.top.i && !this.follow) this.onShift(h - s.h)
      s.h = h
      this.dirty = true
    }
    s.measured = true
    return h
  }

  private sums(): Float64Array {
    if (!this.dirty && this.prefix.length === this.slots.length + 1) return this.prefix
    if (this.prefix.length !== this.slots.length + 1) this.prefix = new Float64Array(this.slots.length + 1)
    let n = 0
    this.slots.forEach((s, i) => {
      this.prefix[i] = n
      n += s.h
    })
    this.prefix[this.slots.length] = n
    this.dirty = false
    return this.prefix
  }
  get total(): number {
    return this.sums()[this.slots.length]!
  }
  get scrollTop(): number {
    return (this.sums()[this.top.i] ?? 0) + this.top.off
  }
  get viewHeight(): number {
    return this.viewH
  }

  /** Puts the anchor so that the last row sits at the bottom of the view. */
  private anchorBottom(): void {
    let room = this.viewH
    let i = this.slots.length
    while (i > 0 && room > 0) room -= this.measure(--i)
    this.top = { i, off: Math.max(0, -room) }
  }
  private normalise(): void {
    const t = this.top
    while (t.off < 0 && t.i > 0) t.off += this.measure(--t.i)
    if (t.off < 0) t.off = 0
    while (t.i < this.slots.length && t.off >= this.measure(t.i)) t.off -= this.slots[t.i++]!.h
    if (t.i >= this.slots.length) this.follow = true
    else {
      let below = -t.off
      let i = t.i
      for (; i < this.slots.length && below <= this.viewH; i++) below += this.measure(i)
      if (below <= this.viewH) this.follow = true
    }
    if (this.follow) {
      this.newSince = 0
      this.anchorBottom()
    }
  }

  scrollBy(rows: number): void {
    if (!this.options || (this.follow && rows > 0)) return
    if (this.follow) {
      this.anchorBottom()
      if (this.top.i === 0 && this.top.off === 0) return
      this.follow = false
      this.newSince = 0
    }
    this.top.off += rows
    this.normalise()
    this.onChange()
  }
  toBottom(): void {
    this.follow = true
    this.newSince = 0
    this.onChange()
  }
  toTop(): void {
    this.follow = false
    this.top = { i: 0, off: 0 }
    if (this.options) this.normalise()
    this.onChange()
  }
  /** Scrolls so that `fraction` (0–1) of the content lies above the view. */
  toFraction(fraction: number): void {
    const p = this.sums()
    const row = Math.max(0, Math.round(fraction * Math.max(0, this.total - this.viewH)))
    let lo = 0
    let hi = this.slots.length
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (p[mid]! <= row) lo = mid
      else hi = mid - 1
    }
    this.follow = false
    this.top = { i: Math.min(lo, Math.max(0, this.slots.length - 1)), off: row - p[Math.min(lo, this.slots.length)]! }
    this.normalise()
    this.onChange()
  }

  /** Entry under a view row, with the row inside the entry. */
  at(y: number): { entry: Entry; row: number; toggles: boolean } | null {
    let left = y + this.top.off
    for (let i = this.top.i; i < this.slots.length; i++) {
      const s = this.slots[i]!
      if (left < s.h) {
        const row = left - (i ? 1 : 0)
        return row < 0 ? null : { entry: s.entry, row, toggles: row < (s.r?.toggle ?? 0) }
      }
      left -= s.h
    }
    return null
  }
  toggle(entry: Entry, open = !entry.open): void {
    entry.open = open
    this.touch(entry)
  }

  /** Content row in absolute coordinates, for text selection. */
  row = (abs: number): Line | null => {
    const p = this.sums()
    if (abs < 0 || abs >= this.total) return null
    let lo = 0
    let hi = this.slots.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (p[mid]! <= abs) lo = mid
      else hi = mid - 1
    }
    this.measure(lo)
    const k = abs - p[lo]! - (lo ? 1 : 0)
    return k < 0 ? [] : (this.slots[lo]!.r?.lines[k] ?? [])
  }

  paint(ctx: PaintContext, o: Omit<RenderOptions, 'hover' | 'now' | 'theme' | 'width'> & { fade?: boolean }): void {
    const { rect, clip, buf } = ctx
    this.viewH = rect.h
    this.options = { ...o, now: Date.now(), theme: ctx.theme, width: rect.w, hover: false }
    const epoch = `${rect.w}|${ctx.theme.name}|${o.colors}|${o.thinking}|${o.animation}`
    if (epoch !== this.epoch) {
      if (this.epoch && !this.epoch.startsWith(`${rect.w}|`)) for (const s of this.slots) s.measured = false
      this.epoch = epoch
      this.measureFrom = 0
    }
    if (rect.w < 4 || rect.h < 1) return
    if (!this.follow || !o.animation || o.fade === false) this.fades.clear()
    const pending = this.fades
    if (pending.size) this.fades = new Map()
    if (this.follow) this.anchorBottom()
    else this.normalise()
    let y = rect.y - this.top.off
    for (let i = this.top.i; i < this.slots.length && y < rect.y + rect.h; i++) {
      const s = this.slots[i]!
      this.measure(i)
      const e = s.entry
      if (s.r!.live) ctx.animate(e.kind === 'thinking' ? 1000 - ((this.options.now - e.t0) % 1000) : o.animation ? 66 : 1000)
      let row = y + (i && s.h ? 1 : 0)
      const top = row
      for (const l of s.r!.lines) {
        if (row >= rect.y && row < rect.y + rect.h) paintLine(buf, rect.x, row, l, clip)
        row++
      }
      const fade = pending.get(e)
      if (fade && (e.kind === 'text' || (e.kind === 'thinking' && o.thinking !== 'hidden'))) {
        const open = e.open ?? o.thinking === 'expanded'
        const mode = e.kind === 'text' ? 'text' : open ? 'expanded' : 'collapsed'
        if (fade.paint(ctx, top, row, e.text.length, mode) || e.live) this.fades.set(e, fade)
      }
      y += s.h
    }
    if (this.rendered.size > KEEP) this.trim()
  }

  /** Drops rendered lines far from the view; heights stay known. */
  private trim(): void {
    const lo = this.top.i - 100
    const hi = this.top.i + 200
    this.slots.forEach((s, i) => {
      if (s.r && (i < lo || i > hi)) {
        s.r = null
        this.rendered.delete(s)
      }
    })
  }

  /** Measures entries for a few milliseconds. Returns true while some are left. */
  measureSlice(ms: number): boolean {
    if (!this.options) return false
    const end = performance.now() + ms
    while (this.measureFrom < this.slots.length) {
      const s = this.slots[this.measureFrom]!
      if (!s.measured) this.measure(this.measureFrom)
      this.measureFrom++
      if (performance.now() > end) break
    }
    if (this.rendered.size > KEEP) this.trim()
    return this.measureFrom < this.slots.length
  }
}
