import { marked, type Token, type Tokens } from 'marked'
import { decodeEntities } from '../tools/html.ts'
import { Attr, type Style } from './buffer.ts'
import { highlight } from './highlight.ts'
import { type Line, lineWidth, type Span, wrapLine } from './spans.ts'
import type { Theme } from './theme.ts'
import { sanitize } from './width.ts'

const add = (s: Style, o: Style): Style => ({ ...s, ...o, attrs: (s.attrs ?? 0) | (o.attrs ?? 0) })

function inline(tokens: Token[] | undefined, style: Style, t: Theme): Line {
  const out: Line = []
  const put = (text: string, s: Style) => {
    if (text) out.push({ text, style: s })
  }
  for (const k of tokens ?? []) {
    switch (k.type) {
      case 'strong':
        out.push(...inline((k as Tokens.Strong).tokens, add(style, { attrs: Attr.bold }), t))
        break
      case 'em':
        out.push(...inline((k as Tokens.Em).tokens, add(style, { attrs: Attr.italic }), t))
        break
      case 'del':
        out.push(...inline((k as Tokens.Del).tokens, add(style, { attrs: Attr.strike }), t))
        break
      case 'codespan':
        put((k as Tokens.Codespan).text, add(style, { fg: t.syntax.string }))
        break
      case 'link': {
        const l = k as Tokens.Link
        out.push(...inline(l.tokens, add(style, { fg: t.info, attrs: Attr.underline }), t))
        const href = l.href.replace(/^mailto:/, '')
        if (href !== l.text && !l.text.includes(href)) put(` (${href})`, add(style, { fg: t.faint }))
        break
      }
      case 'image':
        put(`[${(k as Tokens.Image).text || 'image'}] (${(k as Tokens.Image).href})`, add(style, { fg: t.muted }))
        break
      case 'br':
        put('\n', style)
        break
      case 'escape':
        put((k as Tokens.Escape).text, style)
        break
      case 'html':
        put(/^<br\s*\/?>$/i.test(k.raw) ? '\n' : k.raw, style)
        break
      case 'checkbox':
        break
      default: {
        const x = k as Tokens.Text
        if (x.tokens) out.push(...inline(x.tokens, style, t))
        else put(decodeEntities(x.text ?? k.raw), style)
      }
    }
  }
  return out
}

const pad = (l: Line, w: number, align: string | null): Line => {
  const gap = Math.max(0, w - lineWidth(l))
  if (align === 'right') return [{ text: ' '.repeat(gap) }, ...l]
  if (align === 'center') return [{ text: ' '.repeat(gap >> 1) }, ...l, { text: ' '.repeat(gap - (gap >> 1)) }]
  return [...l, { text: ' '.repeat(gap) }]
}

function table(k: Tokens.Table, width: number, t: Theme): Line[] {
  const cell = (c: Tokens.TableCell, head: boolean) => inline(c.tokens, { fg: t.text, attrs: head ? Attr.bold : 0 }, t)
  const rows = [k.header.map(c => cell(c, true)), ...k.rows.map(r => r.map(c => cell(c, false)))]
  const n = k.header.length
  const want = Array.from({ length: n }, (_, i) => Math.max(1, ...rows.map(r => lineWidth(r[i] ?? []))))
  const room = width - (3 * n + 1)
  const line: Style = { fg: t.border }
  if (room < n * 4) return k.rows.flatMap(r => [...r.flatMap((c, i) => wrapLine([{ text: `${k.header[i]!.text}: `, style: { fg: t.muted } }, ...cell(c, false)], width, 2)), []])
  // Narrow columns keep their size; wide ones share what is left.
  const w = [...want]
  while (w.reduce((a, b) => a + b, 0) > room) {
    const max = Math.max(...w)
    const second = Math.max(1, ...w.filter(x => x < max))
    const wide = w.filter(x => x === max).length
    const over = w.reduce((a, b) => a + b, 0) - room
    const cut = Math.max(1, Math.min(max - second || max, Math.ceil(over / wide)))
    let left = over
    for (let i = 0; i < n && left > 0; i++)
      if (w[i] === max) {
        w[i] = Math.max(1, max - Math.min(cut, left))
        left -= Math.min(cut, left)
      }
  }
  const rule = (a: string, b: string, c: string): Line => [{ text: a + w.map(x => '─'.repeat(x + 2)).join(b) + c, style: line }]
  const out: Line[] = [rule('┌', '┬', '┐')]
  rows.forEach((r, ri) => {
    const cells = w.map((x, i) => wrapLine(r[i] ?? [], x))
    for (let y = 0; y < Math.max(...cells.map(c => c.length)); y++) out.push([{ text: '│ ', style: line }, ...cells.flatMap((c, i): Line => [...pad(c[y] ?? [], w[i]!, k.align[i] ?? null), { text: i === n - 1 ? ' │' : ' │ ', style: line }])])
    if (ri === 0) out.push(rule('├', '┼', '┤'))
  })
  out.push(rule('└', '┴', '┘'))
  return out
}

function block(k: Token, width: number, t: Theme, base: Style): Line[] {
  switch (k.type) {
    case 'space':
    case 'def':
    case 'checkbox':
      return []
    case 'heading': {
      const h = k as Tokens.Heading
      const l = inline(h.tokens, { fg: h.depth <= 2 ? t.accent : t.text, attrs: Attr.bold | (h.depth === 1 ? Attr.underline : 0) }, t)
      return wrapLine(l, width)
    }
    case 'code': {
      const c = k as Tokens.Code
      const lang = (c.lang ?? '').split(/[\s,{]/)[0]!.toLowerCase()
      const inner = Math.max(1, width - 2)
      return highlight(c.text, lang, t).flatMap(l => wrapLine(l, inner)).map(l => {
        const row: Line = [{ text: '▏ ', style: { fg: t.border, bg: t.codeBg } }, ...l.map(s => ({ text: s.text, style: { ...s.style, bg: t.codeBg } }))]
        return [...row, { text: ' '.repeat(Math.max(0, width - lineWidth(row))), style: { bg: t.codeBg } }]
      })
    }
    case 'blockquote':
      return blocks((k as Tokens.Blockquote).tokens, width - 2, t, { ...base, fg: t.muted }).map(l => [{ text: '▎ ', style: { fg: t.border } }, ...l])
    case 'hr':
      return [[{ text: '─'.repeat(Math.min(width, 60)), style: { fg: t.border } }]]
    case 'table':
      return table(k as Tokens.Table, width, t)
    case 'list': {
      const l = k as Tokens.List
      let n = Number(l.start) || 1
      return l.items.flatMap((it, i) => {
        const mark = it.task ? (it.checked ? '✓ ' : '○ ') : l.ordered ? `${n++}. ` : '• '
        const m: Span = { text: mark, style: { fg: it.checked ? t.success : t.accent } }
        const w = lineWidth([m])
        const body = blocks(it.tokens, Math.max(4, width - w), t, base, !l.loose)
        const rows = (body.length ? body : [[]]).map((x, y): Line => (y ? [{ text: ' '.repeat(w) }, ...x] : [m, ...x]))
        return l.loose && i < l.items.length - 1 ? [...rows, []] : rows
      })
    }
    case 'html':
      return wrapLine([{ text: k.raw.trimEnd(), style: { fg: t.muted } }], width)
    default: {
      const x = k as Tokens.Paragraph
      return wrapLine(inline(x.tokens ?? [k], base, t), width)
    }
  }
}

function blocks(tokens: Token[], width: number, t: Theme, base: Style, tight = false): Line[] {
  const out: Line[] = []
  for (const k of tokens) {
    const l = block(k, width, t, base)
    if (!l.length) continue
    if (out.length && !tight) out.push([])
    out.push(...l)
  }
  return out
}

/** Renders Markdown, reusing the lines of blocks that did not change since the last call. */
export class MarkdownView {
  private cache = new Map<string, Line[]>()
  private key = ''
  render(text: string, width: number, theme: Theme, ready = true): Line[] {
    const key = `${width}|${theme.name}|${ready}`
    if (key !== this.key) {
      this.cache.clear()
      this.key = key
    }
    const next = new Map<string, Line[]>()
    const out: Line[] = []
    for (const k of marked.lexer(sanitize(text))) {
      const id = `${k.type}\0${k.raw}`
      const l = this.cache.get(id) ?? block(k, Math.max(8, width), theme, { fg: theme.text })
      next.set(id, l)
      if (!l.length) continue
      if (out.length) out.push([])
      out.push(...l)
    }
    this.cache = next
    return out
  }
}

