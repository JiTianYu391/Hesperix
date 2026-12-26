import { useSyncExternalStore } from 'react'
import { L } from '../../core/i18n.ts'
import { findKeyword } from '../../core/keyword.ts'
import type { TodoItem } from '../../core/types.ts'
import { hitRate } from '../../core/cache.ts'
import { displayPath } from '../../permission/paths.ts'
import { shimmer } from '../animation.ts'
import { Attr, type Style } from '../buffer.ts'
import { mix } from '../color.ts'
import { diffRows } from '../diff-view.ts'
import { Box, Canvas, type NodeMouseEvent, type PaintContext, Text } from '../node.ts'
import { type Line, paintLine, truncateLine, wrapLine } from '../spans.ts'
import type { Theme } from '../theme.ts'
import { graphemes, graphemeWidth, sanitize, stringWidth } from '../width.ts'
import type { PageDialog, PermissionDialog, PickDialog, PromptDialog, SliderDialog } from './dialogs.ts'
import { type Editor, layout, locate, offsetAt } from './editor.ts'
import { type Entry, renderEntry } from './entries.ts'
import { count } from './format.ts'
import type { UI } from './ui.ts'
import { effortSpans, modeMark, workingLine } from './working.ts'

const useUI = (ui: UI) => useSyncExternalStore(ui.subscribe, ui.snapshot, ui.snapshot)

function Conversation({ ui }: { ui: UI }) {
  const tr = ui.transcript
  const at = (e: NodeMouseEvent) => tr.at(e.y)
  const setHover = (e: Entry | null) => {
    if (tr.hover === e) return
    tr.hover = e
    ui.screen.requestFrame()
  }
  const { unread, follow } = tr
  return (
    <Box direction="row" grow={1} basis={0} minHeight={3}>
      <Canvas
        grow={1}
        marginLeft={1}
        marginRight={1}
        paint={c => {
          tr.paint(c, { animation: ui.animation, fade: ui.rich, colors: ui.colors, thinking: ui.rt.config.thinking ?? 'collapsed' })
          // The button below is laid out by React, scrolling is not.
          if (tr.follow !== follow || tr.unread !== unread) queueMicrotask(() => ui.bump())
          c.selectable({ id: 'chat', rect: c.rect, scroll: tr.scrollTop, row: tr.row, scrollBy: d => tr.scrollBy(d) })
        }}
        onWheel={e => tr.scrollBy(e.input.delta * 3)}
        onMove={e => {
          const h = at(e)
          setHover(h?.toggles ? h.entry : null)
        }}
        onHover={inside => !inside && setHover(null)}
        onClick={e => {
          const h = at(e)
          if (h?.toggles) tr.toggle(h.entry)
        }}
      />
      <Scrollbar ui={ui} />
      {!follow && (
        <Box position="absolute" bottom={0} left={0} right={0} height={1} align="center">
          <Text
            spans={{ text: `  ${unread ? L(`↓ 回到底部 · ${unread} 条新消息`, `↓ Back to bottom · ${unread} new`) : L('↓ 回到底部', '↓ Back to bottom')}  `, style: { fg: ui.screen.theme.text, bg: ui.hover === 'jump' ? ui.screen.theme.selection : ui.screen.theme.hover } }}
            onHover={i => {
              ui.hover = i ? 'jump' : ''
              ui.bump()
            }}
            onClick={() => {
              tr.toBottom()
              ui.bump()
            }}
          />
        </Box>
      )}
    </Box>
  )
}

function Scrollbar({ ui }: { ui: UI }) {
  const tr = ui.transcript
  const thumb = (h: number) => {
    const size = Math.max(1, Math.round((h * h) / Math.max(h, tr.total)))
    const range = Math.max(1, tr.total - h)
    return { size, top: Math.round(((h - size) * Math.min(tr.scrollTop, range)) / range) }
  }
  const go = (e: NodeMouseEvent) => {
    const { size } = thumb(e.rect.h)
    tr.toFraction(Math.max(0, Math.min(1, (e.y - size / 2) / Math.max(1, e.rect.h - size))))
    ui.bump()
  }
  return (
    <Canvas
      width={1}
      shrink={0}
      onMouseDown={go}
      onDrag={go}
      onWheel={e => tr.scrollBy(e.input.delta * 3)}
      onHover={i => {
        ui.hover = i ? 'bar' : ''
        ui.bump()
      }}
      paint={c => {
        if (tr.total <= c.rect.h) return
        const { size, top } = thumb(c.rect.h)
        for (let y = 0; y < c.rect.h; y++) {
          const on = y >= top && y < top + size
          c.buf.setCell(c.rect.x, c.rect.y + y, on ? '┃' : '│', 1, { fg: on ? (ui.hover === 'bar' ? c.theme.accent : c.theme.muted) : mix(c.theme.background, c.theme.border, 0.5) }, c.clip)
        }
      }}
    />
  )
}

function Working({ ui }: { ui: UI }) {
  if (!ui.work) return null
  return (
    <Canvas
      height={1}
      shrink={0}
      marginTop={1}
      marginLeft={1}
      paint={c => {
        if (!ui.work) return
        const line = workingLine(ui.work, { theme: c.theme, now: Date.now(), width: c.rect.w, animation: ui.animation, frames: ui.frames, supercode: ui.rt.orchestrating, info: ui.rt.selected?.info.effort })
        paintLine(c.buf, c.rect.x, c.rect.y, line, c.clip)
        c.animate(ui.animation ? 50 : 1000)
      }}
    />
  )
}

/** The latest todo list, while work is going on. */
function Todos({ ui }: { ui: UI }) {
  if (!ui.busy) return null
  const last = ui.transcript.entries.findLast(e => e.kind === 'tool' && e.result?.display?.kind === 'todos')
  const items: TodoItem[] = last?.kind === 'tool' && last.result?.display?.kind === 'todos' ? last.result.display.items : []
  const cur = items.find(i => i.status === 'in_progress')
  if (!cur) return null
  const t = ui.screen.theme
  return <Text shrink={0} marginLeft={3} wrap="truncate" spans={[{ text: `▸ ${sanitize(cur.text)}`, style: { fg: t.muted } }, { text: `  ${items.filter(i => i.status === 'completed').length}/${items.length}`, style: { fg: t.faint } }]} />
}

function Queued({ ui }: { ui: UI }) {
  if (!ui.queued.length) return null
  const t = ui.screen.theme
  return (
    <Box shrink={0} marginLeft={1}>
      {ui.queued.slice(-3).map((m, i) => (
        <Text key={i} wrap="truncate" spans={{ text: `⋯ ${sanitize((m.label ?? m.blocks.flatMap(b => (b.type === 'text' && !b.hidden ? [b.text] : [])).join(' ')).replace(/\n/g, ' '))}`, style: { fg: t.muted } }} />
      ))}
    </Box>
  )
}

/** Draws an editor with wrapping, scrolling and the cursor. */
function paintEditor(c: PaintContext, ed: Editor, o: { mask?: boolean; placeholder?: string; style?: (i: number) => Style | undefined }): { rows: number; from: number } {
  const { rect: r, buf, theme: t, clip } = c
  const text = o.mask ? '•'.repeat(graphemes(ed.text).length) : ed.text
  const pos = o.mask ? graphemes(ed.text.slice(0, ed.pos)).length : ed.pos
  const rows = layout(text, Math.max(1, r.w))
  const cur = locate(text, rows, pos)
  const start = Math.max(0, cur.row - r.h + 1)
  if (!text && o.placeholder) buf.text(r.x, r.y, truncateLine([{ text: o.placeholder }], r.w)[0]!.text, { fg: t.faint }, clip)
  for (let y = 0; y < r.h && rows[start + y]; y++) {
    const row = rows[start + y]!
    let x = r.x
    let i = row.start
    for (const g of graphemes(text.slice(row.start, row.end))) {
      const w = graphemeWidth(g)
      if (w) buf.setCell(x, r.y + y, g, w, { fg: t.text, ...o.style?.(i) }, clip)
      x += w
      i += g.length
    }
  }
  // The cursor may stand past a full row.
  c.setCursor(r.x + Math.min(cur.col, r.w), r.y + cur.row - start)
  return { rows: rows.length, from: start }
}

function InputBox({ ui }: { ui: UI }) {
  const t = ui.screen.theme
  const ed = ui.editor
  const width = Math.max(10, ui.screen.width - 6)
  const rows = Math.min(layout(ed.text, width).length, Math.max(3, Math.floor(ui.screen.height / 3)))
  const on = ui.rt.supercode
  const label = `${modeMark(ui.rt.config.modeMark)} supercode`
  let from = 0
  return (
    <Box
      border={t.border}
      shrink={0}
      height={rows + 2}
      direction="row"
      paddingX={1}
      overlay={c => {
        ui.glow.paintBorder(c)
        const r = c.rect
        if (on && r.w > stringWidth(label) + 8 && ui.glow.amount(r.x + r.w - 6, r.y, c.now, c.buf.width, c.buf.height) > 0.5) paintLine(c.buf, r.x + r.w - stringWidth(label) - 5, r.y, [{ text: ` ${label} `, style: { fg: t.supercode.base, attrs: Attr.bold } }], c.clip)
      }}
    >
      <Text spans={{ text: '❯ ', style: { fg: on ? t.supercode.base : t.accent } }} shrink={0} />
      <Canvas
        grow={1}
        paint={c => {
          ui.inputWidth = c.rect.w
          const words = ui.keywordOff ? [] : findKeyword(ed.text)
          const now = Date.now()
          // The glow rests when nobody has typed for a while, so an idle screen stays still.
          const moving = words.length > 0 && ui.animation && now - ui.lastTyped < 8000
          const spans = words.map(w => ({ ...w, line: shimmer(ed.text.slice(w.start, w.end), moving ? now : 0, t.supercode.base, t.supercode.glow, 1800, Attr.bold) }))
          if (moving) c.animate()
          const cmd = /^\/[\w:.-]+/.exec(ed.text)?.[0]
          const known = cmd && ui.commands.some(x => `/${x.name}` === cmd) ? cmd.length : 0
          from = paintEditor(c, ed, {
            placeholder: ui.busy ? L('可以继续输入，会随下一步送达', 'Keep typing; it is delivered with the next step') : L('描述任务，或输入 / 查看命令', 'Describe a task, or type / for commands'),
            style: i => {
              if (i < known) return { fg: t.accent }
              const s = spans.find(w => i >= w.start && i < w.end)
              return s?.line[i - s.start]?.style
            },
          }).from
          ui.cursor = cursorOf(c, ed, from)
          c.selectable({ id: 'input', rect: c.rect, scroll: from, row: y => {
            const r = layout(ed.text, c.rect.w)[y]
            return r ? [{ text: ed.text.slice(r.start, r.end) }] : null
          } })
        }}
        onClick={e => {
          const rs = layout(ed.text, e.rect.w)
          ed.moveTo(offsetAt(ed.text, rs, e.y + from, e.x))
          ui.bump()
        }}
      />
    </Box>
  )
}
function cursorOf(c: PaintContext, ed: Editor, from: number): { x: number; y: number } {
  const p = locate(ed.text, layout(ed.text, Math.max(1, c.rect.w)), ed.pos)
  return { x: c.rect.x + p.col, y: c.rect.y + p.row - from }
}

const COMPLETION_ROWS = 8
function CompletionList({ ui }: { ui: UI }) {
  const c = ui.completion
  if (!c) return null
  const h = Math.min(COMPLETION_ROWS, c.items.length)
  if (c.index < c.scroll) c.scroll = c.index
  if (c.index >= c.scroll + h) c.scroll = c.index - h + 1
  const nameW = Math.min(36, Math.max(...c.items.map(i => stringWidth(i.label))) + 2)
  return (
    <Canvas
      height={h}
      shrink={0}
      marginLeft={2}
      marginRight={1}
      paint={p => {
        const t = p.theme
        for (let y = 0; y < h; y++) {
          const i = y + c.scroll
          const it = c.items[i]
          if (!it) break
          const on = i === c.index
          const bg = on || i === c.hover ? t.hover : 0
          p.buf.fill({ x: p.rect.x, y: p.rect.y + y, w: p.rect.w, h: 1 }, { bg }, ' ', p.clip)
          const w = c.kind === 'file' ? p.rect.w - 2 : nameW
          paintLine(p.buf, p.rect.x, p.rect.y + y, [{ text: on ? '▸ ' : '  ', style: { fg: t.accent, bg } }, ...truncateLine([{ text: sanitize(it.label), style: { fg: on ? t.accent : t.text, bg } }], w)], p.clip)
          if (it.detail) paintLine(p.buf, p.rect.x + nameW + 2, p.rect.y + y, truncateLine([{ text: sanitize(it.detail), style: { fg: t.muted, bg } }], p.rect.w - nameW - 3), p.clip)
        }
      }}
      onMove={e => {
        c.hover = e.y + c.scroll
        ui.bump()
      }}
      onHover={i => {
        if (!i) c.hover = -1
        ui.bump()
      }}
      onWheel={e => {
        c.index = Math.max(0, Math.min(c.items.length - 1, c.index + e.input.delta))
        ui.bump()
      }}
      onClick={e => ui.accept(e.y + c.scroll)}
    />
  )
}

function Status({ ui }: { ui: UI }) {
  const t = ui.screen.theme
  const { rt } = ui
  const s = rt.selected
  const muted = (text: string, id = ''): Line => [{ text, style: { fg: id && ui.hover === id ? t.text : t.muted, ...(id && ui.hover === id ? { bg: t.hover } : {}) } }]
  const click = (id: string, f: () => void) => ({
    onHover: (i: boolean) => {
      ui.hover = i ? id : ''
      ui.bump()
    },
    onClick: f,
  })
  const cmd = (name: string) => () => {
    if (!ui.dialog) void ui.command(ui.commands.find(c => c.name === name)!, '')
  }
  const ctx = s?.info.context
  const used = rt.agent.contextReported
  const pct = ctx && used ? Math.min(100, Math.round((rt.agent.contextUsed / ctx) * 100)) : undefined
  const ctxText = pct !== undefined ? L(`上下文 ${pct}%`, `context ${pct}%`) : used ? L(`上下文 ${count(used)} / 未知`, `context ${count(used)} / unknown`) : ''
  const hit = hitRate(rt.agent.cache.total)
  const hitText = hit === undefined ? '' : L(`缓存 ${Math.round(hit * 100)}%`, `cache ${Math.round(hit * 100)}%`)
  const mode = rt.permissions.mode
  const cycle = click('mode', () => {
    rt.cycleMode()
    ui.bump()
  })
  const modeColor = mode === 'plan' ? t.info : mode === 'accept-edits' ? t.warning : t.muted
  const w = ui.screen.width
  const dir = displayPath(rt.ws.cwd, '/nowhere')
  const effort = rt.effort === 'off' ? L('不思考', 'no thinking') : (rt.effort ?? s?.info.effort?.default ?? L('默认', 'default'))
  return (
    <Box direction="row" height={1} shrink={0} paddingX={1} gap={2}>
      <Text shrink={1} wrap="truncate" spans={s ? muted(s.info.label, 'model') : [{ text: L('未选择模型', 'no model'), style: { fg: t.warning } }]} {...click('model', cmd('model'))} />
      {s && !rt.supercode && (s.info.effort || rt.effort) && (
        <Canvas
          width={stringWidth(effort)}
          height={1}
          shrink={0}
          paint={c => {
            const e = effortSpans(effort, t, s.info.effort, rt.effort ?? s.info.effort?.default, Date.now(), ui.animation && ui.busy)
            paintLine(c.buf, c.rect.x, c.rect.y, e.line, c.clip, ui.hover === 'effort' ? { bg: t.hover } : undefined)
            if (e.moving) c.animate(66)
          }}
          {...click('effort', cmd('effort'))}
        />
      )}
      {rt.supercode && <Text shrink={0} spans={{ text: `${modeMark(rt.config.modeMark)} supercode${rt.effectiveEffort() ? ` · ${rt.effectiveEffort()}` : ''}`, style: { fg: t.supercode.base, attrs: Attr.bold, ...(ui.hover === 'super' ? { bg: t.hover } : {}) } }} {...click('super', cmd('effort'))} />}
      {/* A long path gives way before the model name does. */}
      {w > 70 && <Text shrink={1000} wrap="truncate" spans={muted(dir)} />}
      <Box grow={1} />
      {mode === 'bypass' && <Text shrink={0} spans={{ text: ' ! bypass ', style: { bg: t.error, fg: t.background, attrs: Attr.bold } }} {...cycle} />}
      {ui.toast && Date.now() < ui.toast.until ? (
        <Text shrink={0} wrap="truncate" maxWidth="70%" spans={{ text: ui.toast.text, style: { fg: t.accent } }} />
      ) : (
        <>
          {rt.tasks.active > 0 && <Text shrink={0} spans={muted(L(`${rt.tasks.active} 个 Agent`, `${rt.tasks.active} agents`), 'tasks')} {...click('tasks', cmd('tasks'))} />}
          {ctxText && w > 50 && <Text shrink={0} spans={[{ text: ctxText, style: { fg: (pct ?? 0) > 80 ? t.warning : t.muted } }]} />}
          {hitText && w > 62 && <Text shrink={0} spans={muted(hitText, 'usage')} {...click('usage', cmd('usage'))} />}
          {mode !== 'bypass' && <Text
            shrink={0}
            spans={{ text: mode, style: { fg: modeColor, ...(ui.hover === 'mode' ? { bg: t.hover } : {}) } }}
            {...cycle}
          />}
        </>
      )}
    </Box>
  )
}

const hint = (t: Theme, text: string) => <Text shrink={0} wrap="truncate" spans={{ text, style: { fg: t.faint } }} />

function Pick({ ui, d }: { ui: UI; d: PickDialog }) {
  const t = ui.screen.theme
  type R = { header: string } | { i: number }
  const items = d.visible
  const rows: R[] = []
  let group: string | undefined
  items.forEach((it, i) => {
    if (it.group !== undefined && it.group !== group) rows.push({ header: it.group })
    group = it.group
    rows.push({ i })
  })
  const max = Math.max(3, Math.floor(ui.screen.height * 0.6) - 5)
  const h = Math.max(1, Math.min(max, rows.length))
  d.rows = h
  const at = rows.findIndex(r => 'i' in r && r.i === d.index)
  if (at >= 0) {
    // Keep the header of the first entry in view as well.
    const top = at > 0 && 'header' in rows[at - 1]! ? at - 1 : at
    if (top < d.scroll) d.scroll = top
    if (at >= d.scroll + h) d.scroll = at - h + 1
  }
  d.scroll = Math.max(0, Math.min(d.scroll, rows.length - h))
  const hit = (y: number) => {
    const r = rows[y + d.scroll]
    return r && 'i' in r ? r.i : -1
  }
  const cur = d.current
  const keys = [L('↑↓ 选择', '↑↓ move'), L('Enter 确认', 'Enter choose'), ...(d.o.keys ?? []).map(k => k.label), L('Esc 返回', 'Esc back')].join(' · ')
  return (
    <Box border={t.border} shrink={0} paddingX={1} title={[{ text: sanitize(d.o.title), style: { fg: t.accent, attrs: Attr.bold } }]}>
      {d.o.note ? <Text shrink={0} spans={{ text: sanitize(d.o.note), style: { fg: t.muted } }} /> : null}
      {d.o.filter && <Text shrink={0} wrap="truncate" spans={[{ text: '⌕ ', style: { fg: t.accent } }, d.query ? { text: d.query, style: { fg: t.text } } : { text: L('输入以筛选', 'Type to filter'), style: { fg: t.faint } }]} />}
      <Canvas
        height={h}
        shrink={0}
        paint={c => {
          if (!items.length) c.buf.text(c.rect.x, c.rect.y, L('没有匹配项', 'Nothing matches'), { fg: t.faint }, c.clip)
          for (let y = 0; y < h; y++) {
            const r = rows[y + d.scroll]
            if (!r) break
            const py = c.rect.y + y
            if ('header' in r) {
              paintLine(c.buf, c.rect.x, py, truncateLine([{ text: sanitize(r.header), style: { fg: t.muted, attrs: Attr.bold } }], c.rect.w), c.clip)
              continue
            }
            const it = items[r.i]!
            const on = r.i === d.index
            const bg = on || r.i === d.hover ? t.hover : 0
            c.buf.fill({ x: c.rect.x, y: py, w: c.rect.w, h: 1 }, { bg }, ' ', c.clip)
            const right = it.right ? stringWidth(it.right) + 1 : 0
            const num = !d.o.filter && items.length < 10 ? `${r.i + 1}. ` : ''
            paintLine(c.buf, c.rect.x, py, truncateLine([{ text: `${on ? '▸ ' : '  '}${num}`, style: { fg: t.accent, bg } }, { text: sanitize(it.label), style: { fg: it.disabled ? t.faint : on ? t.accent : t.text, bg, attrs: on ? Attr.bold : 0 } }, ...(it.detail ? [{ text: `  ${sanitize(it.detail)}`, style: { fg: t.muted, bg } }] : [])], c.rect.w - right), c.clip)
            if (it.right) paintLine(c.buf, c.rect.x + c.rect.w - right, py, [{ text: it.right, style: { fg: t.muted, bg } }], c.clip)
          }
          if (d.o.filter) c.setCursor(c.rect.x + 2 + stringWidth(d.query), c.rect.y - 1)
        }}
        onMove={e => {
          d.hover = hit(e.y)
          ui.bump()
        }}
        onHover={i => {
          if (!i) d.hover = -1
          ui.bump()
        }}
        onWheel={e => {
          d.move(e.input.delta)
          ui.bump()
        }}
        onClick={e => {
          const i = hit(e.y)
          if (i >= 0) d.choose(i)
          ui.bump()
        }}
      />
      {d.o.items.some(i => i.hint) && <Text shrink={0} wrap="truncate" spans={{ text: cur?.hint ?? ' ', style: { fg: t.info } }} />}
      {hint(t, keys)}
    </Box>
  )
}

function Prompt({ ui, d }: { ui: UI; d: PromptDialog }) {
  const t = ui.screen.theme
  return (
    <Box border={t.border} shrink={0} paddingX={1} title={[{ text: sanitize(d.o.title), style: { fg: t.accent, attrs: Attr.bold } }]}>
      {d.o.note ? <Text shrink={0} spans={{ text: d.o.note, style: { fg: t.muted } }} /> : null}
      <Box direction="row" height={1} shrink={0}>
        <Text spans={{ text: '❯ ', style: { fg: t.accent } }} shrink={0} />
        <Canvas grow={1} height={1} paint={c => void paintEditor(c, d.editor, { mask: !!d.o.mask, placeholder: d.o.placeholder ?? '' })} />
      </Box>
      <Text shrink={0} wrap="truncate" spans={d.problem ? { text: d.problem, style: { fg: t.error } } : { text: L('Enter 确认 · Esc 返回', 'Enter confirm · Esc back'), style: { fg: t.faint } }} />
    </Box>
  )
}

function permissionLines(d: PermissionDialog, width: number, t: Theme, colors: boolean): Line[] {
  const key = `${width}|${t.name}|${colors}`
  if (d.cache?.key === key) return d.cache.lines
  const { req } = d
  const lines: Line[] = []
  if (req.diffs) req.diffs.forEach((f, i) => lines.push(...(i ? [[]] : []), ...diffRows(f, width, t)))
  else {
    const a = req.access
    const text = req.detail ?? (a.kind === 'fetch' ? a.url : a.kind === 'read' || a.kind === 'write' ? a.paths.join('\n') : a.kind === 'search' ? a.query : req.title)
    for (const l of sanitize(text).split('\n')) lines.push(...wrapLine([{ text: l, style: { fg: t.text } }], width))
  }
  d.cache = { key, lines }
  return lines
}

function Permission({ ui, d }: { ui: UI; d: PermissionDialog }) {
  const t = ui.screen.theme
  const width = Math.max(10, ui.screen.width - 5)
  const lines = permissionLines(d, width, t, ui.colors)
  const h = Math.max(1, Math.min(lines.length, Math.max(3, Math.floor(ui.screen.height * 0.55) - 4)))
  d.size = { rows: lines.length, view: h }
  d.scroll = Math.max(0, Math.min(d.scroll, lines.length - h))
  const more = lines.length > h
  const waiting = ui.dialogs.filter(x => x.kind === 'permission').length - 1
  const title = d.req.title.replace(/\s+/g, ' ')
  return (
    <Box border={t.warning} shrink={0} paddingX={1} title={truncateLine([{ text: d.question ? `${d.question.heading}  ` : L('需要确认  ', 'Confirm  '), style: { fg: t.warning, attrs: Attr.bold } }, { text: sanitize(title), style: { fg: t.text } }], ui.screen.width - 12)}>
      {d.req.agent ? <Text shrink={0} wrap="truncate" spans={{ text: L(`来自子 Agent：${d.req.agent}`, `From sub-agent: ${d.req.agent}`), style: { fg: t.muted } }} /> : null}
      {d.req.reason ? <Text shrink={0} spans={{ text: d.req.reason, style: { fg: t.muted } }} /> : null}
      <Canvas
        height={h}
        shrink={0}
        paint={c => {
          for (let y = 0; y < h; y++) paintLine(c.buf, c.rect.x, c.rect.y + y, lines[y + d.scroll] ?? [], c.clip)
          c.selectable({ id: 'permission', rect: c.rect, scroll: d.scroll, row: r => lines[r] ?? null })
        }}
        onWheel={e => {
          d.scrollBy(e.input.delta * 3)
          ui.bump()
        }}
      />
      {more ? hint(t, L(`第 ${d.scroll + 1}–${d.scroll + h} 行，共 ${lines.length} 行 · 滚轮或 PageUp/PageDown`, `Lines ${d.scroll + 1}–${d.scroll + h} of ${lines.length} · wheel or PageUp/PageDown`)) : null}
      <Box marginTop={1} shrink={0}>
        {d.options.map((o, i) => (
          <Text
            key={o.id}
            wrap="truncate"
            shrink={0}
            spans={{ text: `${i === d.index ? '▸' : ' '} ${i + 1}. ${sanitize(o.label)}`, style: { fg: i === d.index ? t.accent : t.text, attrs: i === d.index ? Attr.bold : 0, ...(i === d.hover ? { bg: t.hover } : {}) } }}
            onHover={x => {
              d.hover = x ? i : -1
              ui.bump()
            }}
            onClick={() => {
              d.choose(i)
              ui.bump()
            }}
          />
        ))}
      </Box>
      {d.reason ? (
        <Box direction="row" height={1} shrink={0}>
          <Text spans={{ text: L('  原因 ❯ ', '  Reason ❯ '), style: { fg: t.accent } }} shrink={0} />
          <Canvas grow={1} height={1} paint={c => void paintEditor(c, d.reason!, { placeholder: L('告诉它该怎么做；留空则停下', 'Say what to do instead; empty stops here') })} />
        </Box>
      ) : null}
      {hint(t, `${d.reason ? L('Enter 发送 · Esc 返回', 'Enter send · Esc back') : d.question ? L('↑↓ + Enter · Esc 等于否', '↑↓ + Enter · Esc means no') : L('1/2/3 或 ↑↓ + Enter · Esc 拒绝', '1/2/3 or ↑↓ + Enter · Esc declines')}${waiting > 0 ? L(` · 还有 ${waiting} 个待确认`, ` · ${waiting} more waiting`) : ''}`)}
    </Box>
  )
}

function SliderPanel({ ui, d }: { ui: UI; d: SliderDialog }) {
  const t = ui.screen.theme
  const s = d.slider
  const move = (e: NodeMouseEvent) => d.select(s.nearest(e.input.x))
  return (
    <Box border={t.border} shrink={0} paddingX={1} title={[{ text: L('思考强度', 'Thinking effort'), style: { fg: s.onSuper ? t.supercode.base : t.accent, attrs: Attr.bold } }, { text: `  ${ui.rt.selected?.info.label ?? ''}`, style: { fg: t.muted } }]} overlay={c => ui.glow.paintBorder(c)}>
      <Canvas
        height={4}
        shrink={0}
        marginTop={1}
        paint={c => s.paint(c, ui.animation)}
        onMouseDown={move}
        onDrag={move}
        onMove={e => {
          s.hover = s.nearest(e.input.x)
          ui.bump()
        }}
        onHover={i => {
          if (!i) s.hover = -1
          ui.bump()
        }}
        onWheel={e => d.select(s.index + e.input.delta)}
      />
      {d.cost && s.index !== d.first ? <Text shrink={0} marginTop={1} wrap="wrap" spans={{ text: d.cost, style: { fg: t.warning } }} /> : null}
      <Box direction="row" marginTop={1} shrink={0} gap={2}>
        {d.cost && s.index !== d.first ? null : hint(t, L('←/→ 调整 · 可点击或拖动', '←/→ adjust · click or drag'))}
        {([['ok', L('Enter 确认', 'Enter confirm'), true], ['no', L('Esc 取消', 'Esc cancel'), false]] as const).map(([id, text, v]) => (
          <Text key={id} shrink={0} spans={{ text, style: { fg: ui.hover === id ? t.text : t.muted, ...(ui.hover === id ? { bg: t.hover } : {}) } }} onHover={i => {
            ui.hover = i ? id : ''
            ui.bump()
          }} onClick={() => d.done(v)} />
        ))}
      </Box>
    </Box>
  )
}

function Page({ ui, d }: { ui: UI; d: PageDialog }) {
  const { theme: t, width, height } = ui.screen
  const { lines } = renderEntry(d.entry(), { width: Math.max(4, width - 5), theme: t, now: Date.now(), animation: false, hover: false, colors: ui.colors, thinking: 'expanded' })
  d.rows = lines.length
  d.height = Math.max(1, Math.min(d.rows, d.compact ? Math.floor(height * 0.5) - 3 : height - 5))
  d.move(0)
  return (
    <Box border={t.accent} paddingX={1} title={[{ text: ' ' + d.title + ' ', style: { fg: t.accent, attrs: Attr.bold } }]} grow={d.compact ? 0 : 1}>
      <Canvas height={d.height} shrink={0} paint={c => {
        for (let y = 0; y < d.height; y++) paintLine(c.buf, c.rect.x, c.rect.y + y, lines[y + d.scroll] ?? [], c.clip)
        c.selectable({ id: 'page', rect: c.rect, scroll: d.scroll, row: r => lines[r] ?? null })
      }} onWheel={e => { d.move(e.input.delta * 3); ui.bump() }} />
      {hint(t, L('Esc 关闭', 'Esc close') + (d.copy ? L(' · c 复制链接', ' · c copy link') : '') + (d.rows > d.height ? ' · ↑↓ PgUp/PgDn · ' + (d.scroll + 1) + '–' + (d.scroll + d.height) + '/' + d.rows : ''))}
    </Box>
  )
}

export function App({ ui }: { ui: UI }) {
  useUI(ui)
  const d = ui.dialog
  if (d?.kind === 'page' && !d.compact) return <Box width="100%" height="100%"><Page ui={ui} d={d} /><Status ui={ui} /></Box>
  return (
    <Box width="100%" height="100%">
      <Conversation ui={ui} />
      <Working ui={ui} />
      <Todos ui={ui} />
      <Queued ui={ui} />
      <Box shrink={0} marginTop={1}>
        {!d && <CompletionList ui={ui} />}
        {!d ? <InputBox ui={ui} /> : d.kind === 'page' ? <Page ui={ui} d={d} /> : d.kind === 'pick' ? <Pick ui={ui} d={d} /> : d.kind === 'prompt' ? <Prompt ui={ui} d={d} /> : d.kind === 'permission' ? <Permission ui={ui} d={d} /> : <SliderPanel ui={ui} d={d} />}
      </Box>
      <Status ui={ui} />
    </Box>
  )
}
