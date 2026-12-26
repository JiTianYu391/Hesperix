import { BRAND } from '../brand.ts'

/** Where the mode keyword occurs as a word of its own: not in backticks, not inside paths or identifiers. */
export function findKeyword(text: string): { start: number; end: number }[] {
  const word = BRAND.mode.name
  const code: [number, number][] = []
  for (const m of text.matchAll(/(`+)[\s\S]*?(?:\1|$)/g)) code.push([m.index, m.index + m[0].length])
  const out: { start: number; end: number }[] = []
  for (const m of text.matchAll(new RegExp(word, 'gi'))) {
    const start = m.index
    const end = start + word.length
    if (code.some(([a, b]) => start >= a && start < b)) continue
    const before = text[start - 1] ?? ' '
    const after = text.slice(end, end + 2)
    if (/[\w/\\.@~#$-]/.test(before) || /^[\w/\\-]/.test(after) || /^\.\w/.test(after)) continue
    out.push({ start, end })
  }
  return out
}
