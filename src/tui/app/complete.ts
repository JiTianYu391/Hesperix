import type { Editor } from './editor.ts'

export interface Suggestion {
  label: string
  detail?: string
  /** Replaces the typed token. */
  insert: string
}
export interface Completion {
  kind: 'command' | 'file'
  from: number
  to: number
  items: Suggestion[]
  index: number
  hover: number
  scroll: number
}

/** Rates how well `query` matches; higher is better, -1 means no match. */
export function fuzzy(query: string, text: string): number {
  if (!query) return 0
  const q = query.toLowerCase()
  const t = text.toLowerCase()
  const base = t.slice(t.lastIndexOf('/', t.length - 2) + 1)
  if (base.startsWith(q)) return 1000 - text.length
  const i = t.indexOf(q)
  if (i >= 0) return 700 - i - text.length / 10
  let at = -1
  let score = 400
  for (const c of q) {
    const n = t.indexOf(c, at + 1)
    if (n < 0) return -1
    score -= Math.min(20, n - at - 1)
    at = n
  }
  return score - text.length / 10
}
export function rank<T>(query: string, items: T[], text: (t: T) => string, max: number): T[] {
  return items.map(i => ({ i, s: fuzzy(query, text(i)) })).filter(x => x.s >= 0).sort((a, b) => b.s - a.s).slice(0, max).map(x => x.i)
}

/** The token at the cursor that could be completed. */
export function tokenAt(ed: Pick<Editor, 'text' | 'pos'>): { kind: 'command' | 'file'; from: number; to: number; query: string } | null {
  const before = ed.text.slice(0, ed.pos)
  const cmd = /^\/([^\s/]*)$/.exec(before)
  if (cmd) return { kind: 'command', from: 0, to: ed.pos, query: cmd[1]! }
  const file = /(?:^|\s)@("?)([^\s"]*)$/.exec(before)
  if (file) return { kind: 'file', from: ed.pos - file[2]!.length - file[1]!.length - 1, to: ed.pos, query: file[2]! }
  return null
}
