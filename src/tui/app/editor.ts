import { graphemes, graphemeWidth, stringWidth } from '../width.ts'

export interface Row {
  start: number
  /** Exclusive; a line break is not part of the row. */
  end: number
}

/** Visual rows of `text`, breaking at spaces where possible. The cursor may sit one past the last cell. */
export function layout(text: string, width: number): Row[] {
  const rows: Row[] = []
  let base = 0
  for (const line of text.split('\n')) {
    let start = base
    let w = 0
    let i = base
    let brk = -1
    for (const g of graphemes(line)) {
      const gw = graphemeWidth(g)
      if (w + gw > width && i > start) {
        const cut = brk > start ? brk : i
        rows.push({ start, end: cut })
        start = cut
        w = stringWidth(text.slice(cut, i))
        brk = -1
      }
      w += gw
      i += g.length
      if (g === ' ' || gw === 2) brk = i
    }
    rows.push({ start, end: base + line.length })
    base += line.length + 1
  }
  return rows
}

export function locate(text: string, rows: Row[], pos: number): { row: number; col: number } {
  let row = rows.findIndex((r, i) => pos >= r.start && (pos < r.end || (pos === r.end && rows[i + 1]?.start !== pos)))
  if (row < 0) row = rows.length - 1
  return { row, col: stringWidth(text.slice(rows[row]!.start, pos)) }
}
export function offsetAt(text: string, rows: Row[], row: number, col: number): number {
  const r = rows[Math.max(0, Math.min(rows.length - 1, row))]!
  let w = 0
  let i = r.start
  for (const g of graphemes(text.slice(r.start, r.end))) {
    const gw = graphemeWidth(g)
    if (w + gw / 2 > col) break
    w += gw
    i += g.length
  }
  // The end of a wrapped row belongs to the next one.
  if (i === r.end && i > r.start && rows[row + 1]?.start === i) i -= graphemes(text.slice(r.start, r.end)).at(-1)!.length
  return i
}

const WORD = /[\p{L}\p{N}_]/u
const PASTE = /\[(?:粘贴|Pasted) #(\d+)[^\]]*\]/g

/** Text model of the input box. Knows nothing about drawing. */
export class Editor {
  text = ''
  pos = 0
  /** Long pastes are shown as a short marker and expanded on sending. */
  private pastes = new Map<number, string>()
  private pasteNo = 0
  private undoStack: { text: string; pos: number }[] = []
  private lastKind = ''
  private goal: number | null = null
  private killed = ''
  history: string[] = []
  private histAt = -1
  private draft = ''

  private save(kind: string): void {
    if (kind !== this.lastKind || kind === 'other') {
      this.undoStack.push({ text: this.text, pos: this.pos })
      if (this.undoStack.length > 200) this.undoStack.shift()
    }
    this.lastKind = kind
    this.goal = null
    this.histAt = -1
  }
  set(text: string, pos = text.length): void {
    this.save('other')
    this.text = text
    this.pos = pos
  }
  insert(s: string): void {
    this.save(/\s/.test(s) || s.length > 4 ? 'other' : 'insert')
    this.text = this.text.slice(0, this.pos) + s + this.text.slice(this.pos)
    this.pos += s.length
  }
  replace(from: number, to: number, s: string): void {
    this.save('other')
    this.text = this.text.slice(0, from) + s + this.text.slice(to)
    this.pos = from + s.length
  }
  paste(s: string, marker: (n: number, lines: number) => string): void {
    const lines = s.split('\n').length
    if (lines <= 8 && s.length <= 1500) return this.insert(s)
    const n = ++this.pasteNo
    this.pastes.set(n, s)
    this.insert(marker(n, lines))
  }
  /** The text with paste markers replaced by what was pasted. */
  expanded(): string {
    return this.text.replace(PASTE, (m, n) => this.pastes.get(Number(n)) ?? m)
  }

  private prev(): number {
    const g = graphemes(this.text.slice(Math.max(0, this.pos - 40), this.pos)).at(-1)
    return this.pos - (g?.length ?? 0)
  }
  private next(): number {
    return this.pos + (graphemes(this.text.slice(this.pos, this.pos + 40))[0]?.length ?? 0)
  }
  private wordLeft(): number {
    let i = this.pos
    while (i > 0 && !WORD.test(this.text[i - 1]!)) i--
    while (i > 0 && WORD.test(this.text[i - 1]!)) i--
    return i
  }
  private wordRight(): number {
    let i = this.pos
    while (i < this.text.length && !WORD.test(this.text[i]!)) i++
    while (i < this.text.length && WORD.test(this.text[i]!)) i++
    return i
  }
  private lineStart(): number {
    return this.text.lastIndexOf('\n', this.pos - 1) + 1
  }
  private lineEnd(): number {
    const i = this.text.indexOf('\n', this.pos)
    return i < 0 ? this.text.length : i
  }
  private cut(from: number, to: number, keep: boolean): void {
    if (from === to) return
    this.save(keep ? 'other' : 'delete')
    if (keep) this.killed = this.text.slice(from, to)
    this.text = this.text.slice(0, from) + this.text.slice(to)
    this.pos = from
  }

  backspace(): void {
    // A paste marker disappears as a whole.
    const m = [...this.text.slice(0, this.pos).matchAll(PASTE)].at(-1)
    this.cut(m && m.index + m[0].length === this.pos ? m.index : this.prev(), this.pos, false)
  }
  delete(): void {
    this.cut(this.pos, this.next(), false)
  }
  deleteWordLeft(): void {
    this.cut(this.wordLeft(), this.pos, true)
  }
  deleteWordRight(): void {
    this.cut(this.pos, this.wordRight(), true)
  }
  deleteToStart(): void {
    this.cut(this.lineStart(), this.pos, true)
  }
  deleteToEnd(): void {
    const e = this.lineEnd()
    this.cut(this.pos, e === this.pos ? Math.min(this.text.length, e + 1) : e, true)
  }
  yank(): void {
    if (this.killed) this.insert(this.killed)
  }
  undo(): void {
    const u = this.undoStack.pop()
    if (!u) return
    this.text = u.text
    this.pos = u.pos
    this.lastKind = ''
  }
  move(to: 'left' | 'right' | 'wordLeft' | 'wordRight' | 'home' | 'end'): void {
    this.goal = null
    this.lastKind = ''
    this.pos = { left: () => this.prev(), right: () => this.next(), wordLeft: () => this.wordLeft(), wordRight: () => this.wordRight(), home: () => this.lineStart(), end: () => this.lineEnd() }[to]()
  }
  moveTo(pos: number): void {
    this.goal = null
    this.lastKind = ''
    this.pos = Math.max(0, Math.min(this.text.length, pos))
  }
  /** Moves by visual rows; returns false at the edge. */
  vertical(d: -1 | 1, width: number): boolean {
    const rows = layout(this.text, width)
    const at = locate(this.text, rows, this.pos)
    if (!rows[at.row + d]) return false
    const col = this.goal ?? at.col
    this.pos = offsetAt(this.text, rows, at.row + d, col)
    this.goal = col
    this.lastKind = ''
    return true
  }
  recall(d: -1 | 1): boolean {
    if (d < 0) {
      const from = this.histAt < 0 ? this.history.length : this.histAt
      if (from === 0) return false
      if (this.histAt < 0) this.draft = this.text
      this.histAt = from - 1
    } else {
      if (this.histAt < 0) return false
      this.histAt = this.histAt + 1 >= this.history.length ? -1 : this.histAt + 1
    }
    this.text = this.histAt < 0 ? this.draft : this.history[this.histAt]!
    this.pos = this.text.length
    this.goal = null
    return true
  }
  /** Takes the text for sending and starts over. */
  take(): string {
    const t = this.expanded()
    if (this.text.trim() && this.history.at(-1) !== this.text) this.history.push(t)
    this.text = ''
    this.pos = 0
    this.undoStack = []
    this.pastes.clear()
    this.histAt = -1
    this.goal = null
    return t
  }
}
