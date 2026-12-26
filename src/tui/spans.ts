import type { CellBuffer, Rect, Style } from './buffer.ts'
import { graphemes, graphemeWidth, stringWidth } from './width.ts'

export interface Span {
  text: string
  style?: Style
}
export type Line = Span[]

export const span = (text: string, style?: Style): Span => (style ? { text, style } : { text })
export const lineWidth = (l: Line): number => l.reduce((n, s) => n + stringWidth(s.text), 0)
export const lineText = (l: Line): string => l.map(s => s.text).join('')

// Characters that must not start / end a visual line in CJK typesetting.
const NO_START = /^[，。、；：？！）】》」』”’…,.;:?!)\]}%]$/
const NO_END = /^[（【《「『“‘([{]$/
const isWide = (g: string) => graphemeWidth(g) === 2

/** Word-wraps styled text. CJK breaks between characters, Latin at spaces; long words are split. */
export function wrapLine(line: Line, width: number, hangingIndent = 0): Line[] {
  if (width <= 0) return [line]
  if (lineWidth(line) <= width && !line.some(s => s.text.includes('\n'))) return [line]
  type Cell = { g: string; w: number; style: Style | undefined }
  const cells: Cell[] = []
  for (const s of line) for (const g of graphemes(s.text)) cells.push({ g, w: g === '\n' ? 0 : graphemeWidth(g), style: s.style })
  const out: Line[] = []
  let start = 0
  const indent = Math.min(hangingIndent, Math.max(0, width - 8))
  const emit = (a: number, b: number) => {
    const l: Line = out.length && indent ? [{ text: ' '.repeat(indent) }] : []
    for (let i = a; i < b; i++) {
      const c = cells[i]!
      const last = l.at(-1)
      if (last && last.style === c.style && !(indent && l.length === 1 && out.length)) last.text += c.g
      else l.push(c.style ? { text: c.g, style: c.style } : { text: c.g })
    }
    out.push(l)
  }
  while (start < cells.length) {
    const room = out.length ? width - indent : width
    let w = 0
    let i = start
    let brk = -1
    while (i < cells.length && cells[i]!.g !== '\n') {
      const c = cells[i]!
      if (w + c.w > room) break
      w += c.w
      i++
      const next = cells[i]
      if (!next) continue
      if (c.g === ' ') brk = i
      else if ((isWide(c.g) || isWide(next.g)) && !NO_START.test(next.g) && !NO_END.test(c.g)) brk = i
      else if (/^[-/]$/.test(c.g) && next.g !== ' ' && i - start > 4) brk = i
    }
    if (i >= cells.length) {
      emit(start, i)
      return out
    }
    if (cells[i]!.g === '\n') {
      emit(start, i)
      start = i + 1
      if (start === cells.length) emit(start, start)
      continue
    }
    if (cells[i]!.g === ' ') {
      emit(start, i)
      start = i + 1
      continue
    }
    const cut = brk > start ? brk : Math.max(i, start + 1)
    let end = cut
    while (end > start && cells[end - 1]!.g === ' ') end--
    emit(start, end)
    start = cut
  }
  if (!out.length) out.push([])
  return out
}

export const wrapLines = (lines: Line[], width: number): Line[] => lines.flatMap(l => wrapLine(l, width))

/** Cuts a styled line to `max` cells, adding an ellipsis when something was removed. */
export function truncateLine(line: Line, max: number): Line {
  if (lineWidth(line) <= max) return line
  const out: Line = []
  let w = 0
  for (const s of line) {
    let t = ''
    for (const g of graphemes(s.text)) {
      const gw = graphemeWidth(g)
      if (w + gw > max - 1) {
        if (max > 0) out.push({ ...s, text: t + '…' })
        return out
      }
      t += g
      w += gw
    }
    out.push({ ...s, text: t })
  }
  return out
}

export function paintLine(buf: CellBuffer, x: number, y: number, line: Line, clip?: Rect, base?: Style): number {
  for (const s of line) x = buf.text(x, y, s.text, base ? { ...base, ...s.style } : s.style, clip)
  return x
}
