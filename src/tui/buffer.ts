import { type Color, DEFAULT } from './color.ts'
import { graphemes, graphemeWidth } from './width.ts'

export const Attr = { bold: 1, dim: 2, italic: 4, underline: 8, inverse: 16, strike: 32 } as const

export interface Style {
  fg?: Color
  bg?: Color
  attrs?: number
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

// Graphemes are interned so cells stay in typed arrays and compare as integers.
const pool: string[] = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i))
const ids = new Map<string, number>()
function intern(g: string): number {
  if (g.length === 1) {
    const c = g.charCodeAt(0)
    if (c < 128) return c
  }
  let id = ids.get(g)
  if (id === undefined) {
    id = pool.length
    pool.push(g)
    ids.set(g, id)
  }
  return id
}
export const glyph = (id: number): string => pool[id]!
const SPACE = 32

/**
 * A grid of cells. A wide character owns two cells: the lead (width 2) and a
 * continuation (width 0). Every write keeps that invariant, so a wide
 * character is either shown whole or not at all.
 */
export class CellBuffer {
  readonly width: number
  readonly height: number
  readonly ch: Uint32Array
  readonly fg: Uint32Array
  readonly bg: Uint32Array
  readonly attrs: Uint8Array
  readonly wide: Uint8Array

  constructor(width: number, height: number) {
    this.width = Math.max(0, width | 0)
    this.height = Math.max(0, height | 0)
    const n = this.width * this.height
    this.ch = new Uint32Array(n).fill(SPACE)
    this.fg = new Uint32Array(n)
    this.bg = new Uint32Array(n)
    this.attrs = new Uint8Array(n)
    this.wide = new Uint8Array(n).fill(1)
  }

  clone(): CellBuffer {
    const b = new CellBuffer(this.width, this.height)
    b.copyFrom(this)
    return b
  }

  copyFrom(o: CellBuffer): void {
    this.ch.set(o.ch)
    this.fg.set(o.fg)
    this.bg.set(o.bg)
    this.attrs.set(o.attrs)
    this.wide.set(o.wide)
  }

  clear(bg: Color = DEFAULT): void {
    this.ch.fill(SPACE)
    this.fg.fill(DEFAULT)
    this.bg.fill(bg)
    this.attrs.fill(0)
    this.wide.fill(1)
  }

  private blank(i: number): void {
    this.ch[i] = SPACE
    this.wide[i] = 1
  }

  /** Blanks the other half of a wide character that a write to `i` is about to break. */
  private release(i: number): void {
    const x = i % this.width
    if (this.wide[i] === 0 && x > 0) this.blank(i - 1)
    else if (this.wide[i] === 2 && x + 1 < this.width) this.blank(i + 1)
  }

  setCell(x: number, y: number, g: string, w: number, style: Style, clip?: Rect): void {
    const x0 = clip ? Math.max(0, clip.x) : 0
    const x1 = clip ? Math.min(this.width, clip.x + clip.w) : this.width
    const y0 = clip ? Math.max(0, clip.y) : 0
    const y1 = clip ? Math.min(this.height, clip.y + clip.h) : this.height
    if (y < y0 || y >= y1 || x + w <= x0 || x >= x1) return
    if (w === 2 && (x < x0 || x + 2 > x1)) {
      // Half of a wide character would be clipped: draw a space in the visible half.
      this.setCell(x < x0 ? x + 1 : x, y, ' ', 1, style, clip)
      return
    }
    const i = y * this.width + x
    this.release(i)
    if (w === 2) this.release(i + 1)
    this.put(i, intern(g), w, style)
    if (w === 2) this.put(i + 1, SPACE, 0, style)
  }

  private put(i: number, id: number, w: number, s: Style): void {
    this.ch[i] = id
    this.wide[i] = w
    if (s.fg !== undefined) this.fg[i] = s.fg
    else this.fg[i] = DEFAULT
    if (s.bg !== undefined) this.bg[i] = s.bg
    this.attrs[i] = s.attrs ?? 0
  }

  /** Writes one line of text and returns the column after it. */
  text(x: number, y: number, s: string, style: Style = {}, clip?: Rect): number {
    const limit = clip ? Math.min(this.width, clip.x + clip.w) : this.width
    for (const g of graphemes(s)) {
      const w = graphemeWidth(g)
      if (w === 0) continue
      if (x >= limit) break
      this.setCell(x, y, g, w, style, clip)
      x += w
    }
    return x
  }

  fill(r: Rect, style: Style, g = ' ', clip?: Rect): void {
    for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) this.setCell(x, y, g, 1, style, clip)
  }

  /** Changes only the background, leaving text intact. */
  tint(x: number, y: number, f: (bg: Color, fg: Color) => { bg?: Color; fg?: Color }): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return
    const i = y * this.width + x
    const r = f(this.bg[i]!, this.fg[i]!)
    if (r.bg !== undefined) this.bg[i] = r.bg
    if (r.fg !== undefined) this.fg[i] = r.fg
  }

  isBlank(x: number, y: number): boolean {
    const i = y * this.width + x
    return this.ch[i] === SPACE && this.wide[i] === 1
  }

  /** Text of a row between two columns; a partly covered wide character counts whole. */
  rowText(y: number, from = 0, to = this.width): string {
    let out = ''
    for (let x = Math.max(0, from); x < Math.min(to, this.width); x++) {
      const i = y * this.width + x
      if (this.wide[i] === 0) {
        if (x === from) out += glyph(this.ch[i - 1]!)
      } else out += glyph(this.ch[i]!)
    }
    return out
  }

  toString(): string {
    return Array.from({ length: this.height }, (_, y) => this.rowText(y).trimEnd()).join('\n')
  }
}
