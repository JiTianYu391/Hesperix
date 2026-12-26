import type { CellBuffer } from './buffer.ts'
import type { MouseInput } from './input.ts'
import type { SelectableRegion } from './node.ts'
import { type Line, lineText } from './spans.ts'
import type { Theme } from './theme.ts'
import { graphemes, graphemeWidth } from './width.ts'
import { Attr } from './buffer.ts'

interface Point {
  row: number
  col: number
}

const cellsOf = (l: Line | null) => {
  const out: { g: string; col: number; w: number }[] = []
  let col = 0
  for (const g of graphemes(l ? lineText(l) : '')) {
    const w = graphemeWidth(g)
    if (w) out.push({ g, col, w })
    col += w
  }
  return out
}
const wordClass = (g: string) => (/\s/.test(g) ? 0 : /[\p{L}\p{N}_\-./~@]/u.test(g) ? 1 : 2)

/** Mouse text selection in content coordinates, so it survives scrolling. */
export class Selection {
  private id: string | null = null
  private anchor: Point = { row: 0, col: 0 }
  private head: Point = { row: 0, col: 0 }
  private right?: MouseInput
  private live = false
  private moved = false
  private onChange: () => void
  /** Called with the text when the button is released. */
  onSelect: (text: string) => void = () => {}

  constructor(onChange: () => void) {
    this.onChange = onChange
  }

  get active(): boolean {
    return this.id !== null && this.moved
  }

  /** Content above the selection grew or shrank. */
  shift(d: number): void {
    if (this.id === null) return
    this.anchor = { ...this.anchor, row: this.anchor.row + d }
    this.head = { ...this.head, row: this.head.row + d }
  }

  clear(): void {
    this.right = undefined
    if (this.id === null) return
    this.id = null
    this.moved = this.live = false
    this.onChange()
  }

  press(e: MouseInput, regions: SelectableRegion[], clicks: number): void {
    // Defer right clicks so dragging can start at the exact cell, even over an existing selection.
    if (e.button === 'right') {
      this.right = e
      return
    }
    const r = regions.findLast(r => e.x >= r.rect.x && e.y >= r.rect.y && e.x < r.rect.x + r.rect.w && e.y < r.rect.y + r.rect.h)
    this.clear()
    if (!r) return
    this.id = r.id
    this.live = true
    const row = e.y - r.rect.y + r.scroll
    const col = e.x - r.rect.x
    this.anchor = this.head = { row, col }
    if (clicks === 1) return
    const cells = cellsOf(r.row(row))
    if (clicks === 3) {
      const last = cells.at(-1)
      this.anchor = { row, col: 0 }
      this.head = { row, col: last ? last.col + last.w : 0 }
    } else {
      const i = cells.findIndex(c => col >= c.col && col < c.col + c.w)
      if (i < 0) return
      const k = wordClass(cells[i]!.g)
      let a = i
      let b = i
      while (a > 0 && wordClass(cells[a - 1]!.g) === k) a--
      while (b + 1 < cells.length && wordClass(cells[b + 1]!.g) === k) b++
      this.anchor = { row, col: cells[a]!.col }
      this.head = { row, col: cells[b]!.col + cells[b]!.w }
    }
    this.moved = true
    this.onChange()
  }

  drag(e: MouseInput, regions: SelectableRegion[]): void {
    if (this.right) this.press({ ...this.right, button: 'left' }, regions, 1)
    const r = regions.find(r => r.id === this.id)
    if (!r || !this.live) return
    // Dragging past an edge scrolls the region and extends the selection.
    if (e.y < r.rect.y) r.scrollBy?.(-1)
    else if (e.y >= r.rect.y + r.rect.h) r.scrollBy?.(1)
    const y = Math.min(r.rect.y + r.rect.h - 1, Math.max(r.rect.y, e.y))
    const row = y - r.rect.y + r.scroll
    const col = Math.min(r.rect.w, Math.max(0, e.x - r.rect.x + (row > this.anchor.row || (row === this.anchor.row && e.x - r.rect.x >= this.anchor.col) ? 1 : 0)))
    this.head = { row, col }
    this.moved = true
    this.onChange()
  }

  /** Ends the gesture; returns true when text was selected. */
  release(regions: SelectableRegion[]): boolean {
    if (this.right) {
      const down = this.right
      this.right = undefined
      const selected = this.text(regions)
      if (selected) {
        this.onSelect(selected)
        return true
      }
      this.press({ ...down, button: 'left' }, regions, 2)
    }
    if (!this.live) return false
    this.live = false
    if (!this.moved) {
      this.id = null
      return false
    }
    const text = this.text(regions)
    if (text) this.onSelect(text)
    return true
  }

  private ordered(): [Point, Point] {
    const { anchor: a, head: b } = this
    return a.row < b.row || (a.row === b.row && a.col <= b.col) ? [a, b] : [b, a]
  }

  text(regions: SelectableRegion[]): string {
    const r = regions.find(r => r.id === this.id)
    if (!r || !this.moved) return ''
    const [a, b] = this.ordered()
    const out: string[] = []
    for (let row = a.row; row <= b.row; row++) {
      const line = r.row(row)
      if (line === null) continue
      const from = row === a.row ? a.col : 0
      const to = row === b.row ? b.col : Infinity
      out.push(cellsOf(line).filter(c => c.col + c.w > from && c.col < to).map(c => c.g).join('').trimEnd())
    }
    return out.join('\n')
  }

  paint(buf: CellBuffer, regions: SelectableRegion[], theme: Theme): void {
    if (!this.moved) return
    const r = regions.find(r => r.id === this.id)
    if (!r) return
    const [a, b] = this.ordered()
    for (let sy = 0; sy < r.rect.h; sy++) {
      const row = sy + r.scroll
      if (row < a.row || row > b.row) continue
      const from = row === a.row ? a.col : 0
      const to = row === b.row ? b.col : Infinity
      for (const c of cellsOf(r.row(row))) {
        if (c.col + c.w <= from || c.col >= to || c.col >= r.rect.w) continue
        for (let k = 0; k < c.w; k++) {
          const x = r.rect.x + c.col + k
          const y = r.rect.y + sy
          if (x >= buf.width || y >= buf.height) continue
          buf.bg[y * buf.width + x] = theme.selection
          // Monochrome terminals drop the background, so mark the cell as well.
          buf.attrs[y * buf.width + x]! |= monochrome.on ? Attr.inverse : 0
        }
      }
    }
  }
}

export const monochrome = { on: false }
