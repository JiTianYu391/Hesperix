import type { DiffLine, FileDiff } from './types.ts'

/** Shortest edit script (Myers). Returns null when the files differ too much to be worth it. */
function myers(a: string[], b: string[], limit: number): ('=' | '-' | '+')[] | null {
  const n = a.length
  const m = b.length
  const max = Math.min(n + m, limit)
  const v = new Int32Array(2 * max + 3)
  const off = max + 1
  const trace: Int32Array[] = []
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[off + k] = x
      if (x >= n && y >= m) return walk(trace, d, n, m)
    }
  }
  return null
}

function walk(trace: Int32Array[], d: number, n: number, m: number): ('=' | '-' | '+')[] {
  const ops: ('=' | '-' | '+')[] = []
  let x = n
  let y = m
  for (; d >= 0; d--) {
    const t = trace[d]!
    const at = (k: number) => t[k + d + 1] ?? 0
    const k = x - y
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
    const px = d === 0 ? 0 : at(prevK)
    const py = d === 0 ? 0 : px - prevK
    while (x > px && y > py) {
      ops.push('=')
      x--
      y--
    }
    if (d > 0) ops.push(x === px ? '+' : '-')
    x = px
    y = py
  }
  return ops.reverse()
}

export const splitLines = (s: string): string[] => {
  if (!s) return []
  const l = s.replace(/\r\n?/g, '\n').split('\n')
  if (l.at(-1) === '') l.pop()
  return l
}

export function diffLines(before: string, after: string): DiffLine[] {
  const a = splitLines(before)
  const b = splitLines(after)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  const am = a.slice(start, a.length - end)
  const bm = b.slice(start, b.length - end)
  const ops = am.length && bm.length ? (myers(am, bm, 1500) ?? [...am.map(() => '-' as const), ...bm.map(() => '+' as const)]) : [...am.map(() => '-' as const), ...bm.map(() => '+' as const)]
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  const ctx = () => out.push({ kind: 'ctx', oldNo: i + 1, newNo: ++j, text: a[i++]! })
  while (i < start) ctx()
  for (const op of ops) {
    if (op === '=') ctx()
    else if (op === '-') out.push({ kind: 'del', oldNo: i + 1, text: a[i++]! })
    else out.push({ kind: 'add', newNo: j + 1, text: b[j++]! })
  }
  while (i < a.length) ctx()
  return out
}

/** A diff with a few unchanged lines around each change. */
export function fileDiff(path: string, before: string | null, after: string | null, context = 3): FileDiff {
  const all = diffLines(before ?? '', after ?? '')
  const keep = new Uint8Array(all.length)
  all.forEach((l, i) => {
    if (l.kind !== 'ctx') keep.fill(1, Math.max(0, i - context), i + context + 1)
  })
  const lines: DiffLine[] = []
  let gap = false
  all.forEach((l, i) => {
    if (keep[i]) {
      if (gap && lines.length) lines.push({ kind: 'gap', text: '' })
      gap = false
      lines.push(l)
    } else gap = true
  })
  return {
    path,
    op: before === null ? 'create' : after === null ? 'delete' : 'modify',
    added: all.filter(l => l.kind === 'add').length,
    removed: all.filter(l => l.kind === 'del').length,
    lines,
  }
}

export function formatDiff(f: FileDiff): string {
  const body = f.lines.map(l => (l.kind === 'gap' ? '@@' : `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}${l.text}`)).join('\n')
  return `--- ${f.op === 'create' ? '/dev/null' : f.path}\n+++ ${f.op === 'delete' ? '/dev/null' : f.path}\n${body}`
}
