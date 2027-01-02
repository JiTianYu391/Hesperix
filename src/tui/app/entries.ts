import { L } from '../../core/i18n.ts'
import type { LoadedSession } from '../../core/session.ts'
import { type FileDiff, type Message, textOf, type TodoItem, type ToolResultBlock } from '../../core/types.ts'
import { Attr, type Style } from '../buffer.ts'
import { mix } from '../color.ts'
import { diffRows } from '../diff-view.ts'
import { MarkdownView } from '../markdown.ts'
import { type Line, lineWidth, truncateLine, wrapLine } from '../spans.ts'
import type { Theme } from '../theme.ts'
import { graphemes, graphemeWidth, sanitize, stringWidth } from '../width.ts'
import { duration } from './format.ts'

interface Base {
  /** Bumped on every change, so rendered lines can be cached. */
  v: number
  open?: boolean
}
export interface ToolEntry extends Base {
  kind: 'tool'
  id: string
  name: string
  label: string
  title: string
  input?: Record<string, unknown>
  state: 'draft' | 'running' | 'asking' | 'done'
  chars?: number
  progress?: string
  result?: ToolResultBlock
  t0: number
  ms?: number
  /** Calls made by a sub-agent. */
  child?: { calls: number; last: string[] }
}
export type Entry =
  | (Base & { kind: 'user'; text: string; queued?: boolean })
  | (Base & { kind: 'text'; text: string; live?: boolean; view?: MarkdownView })
  | (Base & { kind: 'thinking'; text: string; live?: boolean; t0: number; ms: number; view?: MarkdownView })
  | ToolEntry
  | (Base & { kind: 'notice'; level: 'info' | 'warn' | 'error'; text: string })
  | (Base & { kind: 'markdown'; text: string; view?: MarkdownView })
  | (Base & { kind: 'done'; ms: number })
  | (Base & { kind: 'compact'; live?: boolean; summary?: string; t0: number })
  | (Base & { kind: 'logo'; lines: (width: number, theme: Theme) => Line[] })

export interface RenderOptions {
  width: number
  theme: Theme
  now: number
  animation: boolean
  hover: boolean
  /** Set once code colours are available. */
  colors: boolean
  thinking: 'collapsed' | 'expanded' | 'hidden'
}
export interface Rendered {
  lines: Line[]
  /** Changes with time: render again on every frame while visible. */
  live?: boolean
  /** Rows (from the top) that toggle the entry when clicked. */
  toggle?: number
}

const PREVIEW_DIFF = 18
const PREVIEW_OUT = 3
const PREVIEW_ERR = 5
const MAX_OPEN = 3000

const indentLines = (ls: Line[], first: string, rest: string, style: Style): Line[] => ls.map((l, i) => [{ text: i ? rest : first, style }, ...l])

/** The newest thought, cut to one line. */
export function lastThought(text: string): string {
  // GPT summaries are **Header** sections; the newest header is the preview.
  const heads = [...sanitize(text).matchAll(/\*\*([^*\n]+)\*\*/g)]
  if (heads.length) return heads.at(-1)![1]!.trim()
  const t = sanitize(text).replace(/[#*`>]+/g, '').replace(/\s+/g, ' ').trim()
  const parts = t.split(/(?<=[。！？!?;；])\s*|(?<=\.)\s+/).filter(Boolean)
  const last = parts.at(-1) ?? ''
  return last.length < 6 && parts.length > 1 ? `${parts.at(-2)} ${last}` : last
}

function todoLines(items: TodoItem[], width: number, t: Theme): Line[] {
  return items.flatMap(i => {
    const [mark, style]: [string, Style] = i.status === 'completed' ? ['✓', { fg: t.muted, attrs: Attr.strike }] : i.status === 'in_progress' ? ['▸', { fg: t.accent, attrs: Attr.bold }] : ['○', { fg: t.text }]
    return wrapLine([{ text: `${mark} `, style: { fg: i.status === 'completed' ? t.success : t.accent } }, { text: sanitize(i.text), style }], width, 2)
  })
}

function outputLines(text: string, width: number, max: number, fg: number): { lines: Line[]; hidden: number } {
  const rows: Line[] = []
  const src = sanitize(text).split('\n')
  let i = 0
  for (; i < src.length && rows.length < max; i++) rows.push(...wrapLine([{ text: src[i]!, style: { fg } }], width))
  return { lines: rows.slice(0, max), hidden: src.length - i + Math.max(0, rows.length - max) }
}

function toolEntry(e: ToolEntry, o: RenderOptions): Rendered {
  const { theme: t, width } = o
  const live = e.state !== 'done'
  const bad = e.result?.isError
  const pulse = o.animation && (e.state === 'running' || e.state === 'draft') ? mix(t.faint, t.accent, 0.5 + 0.5 * Math.sin(o.now / 260)) : e.state === 'asking' ? t.warning : t.muted
  const dot = live ? pulse : bad ? t.error : t.success
  const base: Style = o.hover ? { bg: t.hover } : {}
  const title = sanitize(e.title).replace(/\n/g, ' ')
  const head: Line = [{ text: '● ', style: { ...base, fg: dot } }, { text: e.label, style: { ...base, fg: t.text, attrs: Attr.bold } }, ...(title || e.state !== 'draft' ? [{ text: `(${title})`, style: { ...base, fg: t.text } }] : [])]
  let headRows = wrapLine(head, width, 2)
  if (!e.open && headRows.length > 2) headRows = [headRows[0]!, truncateLine([...headRows[1]!, { text: '…' }], width)]
  const out: Line[] = [...headRows]
  const gutter: Style = { fg: t.faint }
  const inner = Math.max(8, width - 5)
  const put = (ls: Line[]) => out.push(...indentLines(ls, out.length === headRows.length ? '  ⎿  ' : '     ', '     ', gutter))
  const say = (text: string, fg = t.muted) => put(wrapLine([{ text, style: { fg } }], inner))
  const more = (n: number) => say(L(`… 还有 ${n} 行 ▸`, `… ${n} more lines ▸`), t.faint)
  if (e.child && (live || e.open)) {
    for (const c of e.child.last.slice(e.open ? 0 : -3)) put([truncateLine([{ text: sanitize(c), style: { fg: t.muted } }], inner)])
    if (live) say(L(`已调用 ${e.child.calls} 次工具 · ${duration(o.now - e.t0)}`, `${e.child.calls} tool calls · ${duration(o.now - e.t0)}`), t.faint)
  } else if (e.state === 'draft') {
    if (e.chars && e.chars > 200) say(L(`正在写入参数… ${e.chars} 字符`, `Writing arguments… ${e.chars} characters`), t.faint)
  } else if (e.state === 'asking') say(L('等待确认', 'Waiting for your decision'), t.warning)
  else if (e.state === 'running') {
    const tail = e.progress ? sanitize(e.progress).trimEnd().split('\n').slice(-3) : []
    for (const l of tail) put([truncateLine([{ text: l, style: { fg: t.muted } }], inner)])
    if (o.now - e.t0 > 1500) say(L(`运行中… ${duration(o.now - e.t0)}`, `Running… ${duration(o.now - e.t0)}`), t.faint)
  }
  const r = e.result
  if (r) {
    const d = r.display
    if (d?.kind === 'todos') put(todoLines(d.items, inner, t))
    else if (d?.kind === 'diff') {
      const files: FileDiff[] = d.files
      const many = files.length > 1
      say(L(`${many ? `${files.length} 个文件 ` : ''}+${files.reduce((n, f) => n + f.added, 0)} -${files.reduce((n, f) => n + f.removed, 0)}`, `${many ? `${files.length} files ` : ''}+${files.reduce((n, f) => n + f.added, 0)} -${files.reduce((n, f) => n + f.removed, 0)}`))
      const rows: Line[] = []
      let hidden = 0
      for (const f of files) {
        if (!e.open && rows.length >= PREVIEW_DIFF) hidden += f.lines.length + 1
        else rows.push(...diffRows(f, inner, t, { header: many }))
      }
      const max = e.open ? MAX_OPEN : PREVIEW_DIFF
      put(rows.slice(0, max))
      hidden += Math.max(0, rows.length - max)
      if (hidden) more(hidden)
    } else if (bad && !e.open) {
      const x = outputLines(r.text, inner, PREVIEW_ERR, t.error)
      put(x.lines)
      if (x.hidden) more(x.hidden)
    } else {
      const sum = d?.kind === 'summary' ? d.text : ''
      if (e.open) {
        say(`${sum} ▾`)
        const x = outputLines(r.text, inner, MAX_OPEN, bad ? t.error : t.muted)
        put(x.lines)
        if (x.hidden) say(L(`… 还有 ${x.hidden} 行未显示`, `… ${x.hidden} more lines not shown`), t.faint)
      } else if (e.name === 'bash' || (e.name === 'git' && r.text.split('\n').length <= PREVIEW_OUT)) {
        const x = outputLines(r.text, inner, PREVIEW_OUT, t.muted)
        put(x.lines)
        if (x.hidden) more(x.hidden)
      } else say(`${sum || L('完成', 'Done')} ▸`)
    }
  }
  return { lines: out, live: live && (o.animation || e.state === 'running' || e.state === 'draft'), toggle: e.open ? headRows.length + 1 : out.length }
}

export function renderEntry(e: Entry, o: RenderOptions): Rendered {
  const { theme: t, width } = o
  switch (e.kind) {
    case 'user': {
      const bg = t.userBg
      const rows = sanitize(e.text).split('\n').flatMap(l => wrapLine([{ text: l, style: { fg: e.queued ? t.muted : t.text, bg } }], Math.max(4, width - 3)))
      const lines = rows.map((l, i): Line => {
        const r: Line = [{ text: i ? '  ' : '❯ ', style: { fg: t.accent, bg } }, ...l]
        return [...r, { text: ' '.repeat(Math.max(0, width - lineWidth(r))), style: { bg } }]
      })
      if (e.queued) lines.push([{ text: L('  排队中，会随下一步送达', '  Queued; delivered with the next step'), style: { fg: t.faint } }])
      return { lines }
    }
    case 'text':
      e.view ??= new MarkdownView()
      return { lines: e.view.render(e.text, width, t, o.colors) }
    case 'markdown':
      e.view ??= new MarkdownView()
      return { lines: e.view.render(e.text, width, t, o.colors) }
    case 'thinking': {
      if (o.thinking === 'hidden') return { lines: [] }
      const fg = t.thinking
      const s: Style = { fg, ...(o.hover ? { bg: t.hover } : {}) }
      const open = e.open ?? o.thinking === 'expanded'
      const secs = duration(e.live ? o.now - e.t0 : e.ms)
      const has = e.text.trim().length > 0
      const label = e.live ? L(`∴ 思考 ${secs}`, `∴ Thinking ${secs}`) : L(`∴ 思考了 ${secs}`, `∴ Thought for ${secs}`)
      const head: Line = [{ text: label, style: s }]
      if (e.live && !open) {
        let preview = lastThought(e.text)
        let room = width - lineWidth(head) - 2
        const clipped = stringWidth(preview) > room
        if (clipped) {
          const letters = graphemes(preview)
          let i = letters.length
          while (i && (room -= graphemeWidth(letters[i - 1]!)) >= 1) i--
          preview = letters.slice(i).join('')
        }
        head.push({ text: clipped ? '  …' : '  ', style: s }, { text: preview, style: { ...s, attrs: Attr.italic } })
      } else if (has) head.push({ text: open ? ' ▾' : ' ▸', style: s })
      const lines: Line[] = [truncateLine(head, width)]
      if (open && has) {
        const body = sanitize(e.text.trim()).replace(/\*\*([^*\n]+)\*\*/g, '$1').split('\n').flatMap(l => wrapLine([{ text: l, style: { fg, attrs: Attr.italic } }], Math.max(8, width - 2)))
        lines.push(...body.map((l): Line => [{ text: '  ' }, ...l]))
      }
      return { lines, live: !!e.live, ...(has ? { toggle: 1 } : {}) }
    }
    case 'tool':
      return toolEntry(e, o)
    case 'notice': {
      const fg = e.level === 'error' ? t.error : e.level === 'warn' ? t.warning : t.muted
      const mark = e.level === 'error' ? '✗ ' : e.level === 'warn' ? '! ' : '· '
      return { lines: sanitize(e.text).split('\n').flatMap((l, i) => wrapLine([{ text: i ? '  ' : mark, style: { fg } }, { text: l, style: { fg } }], width, 2)) }
    }
    case 'done':
      return { lines: [[{ text: L(`✻ 用时 ${duration(e.ms)}`, `✻ Took ${duration(e.ms)}`), style: { fg: t.faint } }]] }
    case 'compact': {
      const s: Style = { fg: t.muted }
      if (e.live) return { lines: [[{ text: L(`⇣ 正在压缩上下文… ${duration(o.now - e.t0)}`, `⇣ Compacting the context… ${duration(o.now - e.t0)}`), style: s }]], live: true }
      const head: Line = [{ text: L('⇣ 上下文已压缩为摘要', '⇣ Context compacted into a summary') + (e.summary ? (e.open ? ' ▾' : ' ▸') : ''), style: s }]
      if (!e.open || !e.summary) return { lines: [head], ...(e.summary ? { toggle: 1 } : {}) }
      return { lines: [head, ...new MarkdownView().render(e.summary, width - 2, t, o.colors).map((l): Line => [{ text: '  ' }, ...l])], toggle: 1 }
    }
    case 'logo':
      return { lines: e.lines(width, t) }
  }
}

const blank = (): Base => ({ v: 0 })
export const make = {
  user: (text: string, queued = false): Entry => ({ ...blank(), kind: 'user', text, ...(queued ? { queued } : {}) }),
  text: (text: string, live = false): Entry => ({ ...blank(), kind: 'text', text, ...(live ? { live } : {}) }),
  thinking: (text: string, t0: number, ms = 0, live = false): Entry => ({ ...blank(), kind: 'thinking', text, t0, ms, ...(live ? { live } : {}) }),
  notice: (level: 'info' | 'warn' | 'error', text: string): Entry => ({ ...blank(), kind: 'notice', level, text }),
  markdown: (text: string): Entry => ({ ...blank(), kind: 'markdown', text }),
  done: (ms: number): Entry => ({ ...blank(), kind: 'done', ms }),
}

export interface ToolNames {
  /** Interface label and argument summary of a recorded call. */
  describe(name: string, input: Record<string, unknown>): { label: string; title: string }
}

/** Rebuilds the screen of a saved session. */
export function entriesOf(s: Pick<LoadedSession, 'history'>, names: ToolNames): Entry[] {
  const out: Entry[] = []
  const tools = new Map<string, ToolEntry>()
  const message = (m: Message) => {
    if (m.role === 'user') {
      for (const b of m.blocks) {
        if (b.type !== 'tool_result') continue
        const t = tools.get(b.id)
        if (t) Object.assign(t, { result: b, state: 'done' })
      }
      const text = m.label ?? textOf(m)
      if (text && (m.origin ?? 'user') === 'user') out.push(make.user(text))
      return
    }
    for (const b of m.blocks) {
      if (b.type === 'thinking') {
        if (b.text || b.ms) out.push(make.thinking(b.text, 0, b.ms ?? 0))
      } else if (b.type === 'text') {
        if (b.text.trim()) out.push(make.text(b.text))
      } else if (b.type === 'tool_call') {
        const t: ToolEntry = { v: 0, kind: 'tool', id: b.id, name: b.name, ...names.describe(b.name, b.input), input: b.input, state: 'done', t0: 0 }
        tools.set(b.id, t)
        out.push(t)
      }
    }
  }
  for (const h of s.history) {
    if (h.message) message(h.message)
    else if (h.compacted) out.push({ v: 0, kind: 'compact', t0: 0 })
    else if (h.turnMs !== undefined) out.push(make.done(h.turnMs))
  }
  return out
}
