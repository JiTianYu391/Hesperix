import { L } from '../core/i18n.ts'
import type { FileDiff } from '../core/types.ts'
import { Attr } from './buffer.ts'
import { highlight, languageOf } from './highlight.ts'
import { type Line, lineWidth, wrapLine } from './spans.ts'
import type { Theme } from './theme.ts'
import { sanitize } from './width.ts'

const OP = { create: () => L('新建', 'new file'), delete: () => L('删除', 'deleted'), modify: () => '' }

/** Numbered red/green diff. Long lines wrap; nothing is hidden. */
export function diffRows(f: FileDiff, width: number, t: Theme, o: { header?: boolean } = {}): Line[] {
  const out: Line[] = []
  if (o.header !== false) {
    const op = OP[f.op]()
    out.push([{ text: sanitize(f.path), style: { fg: t.text, attrs: Attr.bold } }, ...(op ? [{ text: `  ${op}`, style: { fg: t.muted } }] : []), { text: `  +${f.added}`, style: { fg: t.success } }, { text: ` -${f.removed}`, style: { fg: t.error } }])
  }
  const max = Math.max(1, ...f.lines.map(l => l.newNo ?? l.oldNo ?? 0))
  const nw = String(max).length
  const body = Math.max(8, width - nw - 3)
  const lang = languageOf(f.path)
  for (const l of f.lines) {
    if (l.kind === 'gap') {
      out.push([{ text: `${' '.repeat(nw)} ⋮`, style: { fg: t.faint } }])
      continue
    }
    const bg = l.kind === 'add' ? t.diffAddBg : l.kind === 'del' ? t.diffDelBg : undefined
    const mark = l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '
    const fg = l.kind === 'add' ? t.diffAddMark : l.kind === 'del' ? t.diffDelMark : t.faint
    const code = highlight(sanitize(l.text), lang, t)[0] ?? []
    wrapLine(code, body).forEach((row, i) => {
      const no = i ? ' '.repeat(nw) : String(l.newNo ?? l.oldNo).padStart(nw)
      const r: Line = [{ text: `${no} ${i ? ' ' : mark} `, style: { fg, ...(bg ? { bg } : {}) } }, ...row.map(s => ({ text: s.text, style: { ...s.style, ...(bg ? { bg } : {}) } }))]
      if (bg) r.push({ text: ' '.repeat(Math.max(0, width - lineWidth(r))), style: { bg } })
      out.push(r)
    })
  }
  return out
}
