import { beforeEach, describe, expect, it } from 'vitest'
import { setLang } from '../../src/core/i18n.ts'
import { findKeyword } from '../../src/core/keyword.ts'
import type { EffortInfo } from '../../src/providers/effort.ts'
import { fuzzy, tokenAt } from '../../src/tui/app/complete.ts'
import { Editor, layout, locate, offsetAt } from '../../src/tui/app/editor.ts'
import { type Entry, entriesOf, lastThought, make, renderEntry, type RenderOptions, type ToolEntry } from '../../src/tui/app/entries.ts'
import { count, duration } from '../../src/tui/app/format.ts'
import { Slider, stopsFor } from '../../src/tui/app/slider.ts'
import { Transcript } from '../../src/tui/app/transcript.ts'
import { effortColor, effortSpans, pickVerb, starFrames, type WorkState, workingLine } from '../../src/tui/app/working.ts'
import { CellBuffer } from '../../src/tui/buffer.ts'
import { luminance } from '../../src/tui/color.ts'
import { copyText } from '../../src/tui/clipboard.ts'
import { MarkdownView } from '../../src/tui/markdown.ts'
import type { PaintContext } from '../../src/tui/node.ts'
import { type Line, lineText, lineWidth } from '../../src/tui/spans.ts'
import { DARK, LIGHT } from '../../src/tui/theme.ts'
import { stringWidth } from '../../src/tui/width.ts'

beforeEach(() => setLang('zh'))
const info = (levels: string[], o: Partial<EffortInfo> = {}): EffortInfo => ({ levels, source: 'api', ...o })
const ctxFor = (w: number, h: number, now = 0): PaintContext & { animated: number } => {
  const rect = { x: 0, y: 0, w, h }
  const c = { buf: new CellBuffer(w, h), rect, clip: rect, theme: DARK, now, animated: 0, animate: () => void c.animated++, setCursor() {}, selectable() {} }
  return c
}
const rows = (c: PaintContext): string[] => Array.from({ length: c.buf.height }, (_, y) => c.buf.rowText(y).trimEnd())

describe('working line', () => {
  const state = (o: Partial<WorkState> = {}): WorkState => ({ phase: 'thinking', t0: 0, lastData: 15_000, verb: '追赶暮色', effort: 'xhigh', ...o })
  const levels = info(['low', 'high', 'xhigh', 'max'])
  const draw = (w: WorkState, now: number, width = 100, o: { animation?: boolean; frames?: string[] } = {}) =>
    workingLine(w, { theme: DARK, now, width, animation: o.animation ?? true, frames: o.frames ?? starFrames({ platform: 'linux', plain: false }), supercode: false, info: levels })
  it('looks as specified', () => {
    expect(lineText(draw(state({ verb: 'Hesperixing' }), 15_000)).slice(1)).toBe(' Hesperixing… (15s • thinking with xhigh effort)')
    expect(lineText(draw(state({ verb: 'Hesperixing', effort: undefined }), 15_000)).slice(1)).toBe(' Hesperixing… (15s • thinking)')
    expect(lineText(draw(state({ verb: 'Hesperixing', phase: 'writing', received: 1234, lastData: 48_000 }), 48_000)).slice(1)).toBe(' Hesperixing… (48s • ↓ 1.2k tokens • esc 中断)')
    expect(lineText(draw(state({ phase: 'writing', lastData: 16_000, received: 9, thought: { at: 15_000, ms: 8000 } }), 16_000))).toContain('thought for 8s')
    expect(lineText(draw(state({ verb: 'V', received: 735, effort: 'high' }), 19_000)).slice(1)).toBe(' V… (19s • ↓ 735 tokens • thinking with high effort)')
    // No numbers are invented when the vendor reports none.
    expect(lineText(draw(state({ phase: 'writing', lastData: 48_000 }), 48_000))).not.toContain('token')
  })
  it('keeps one width in every frame and never exceeds the terminal', () => {
    for (const phase of ['thinking', 'writing', 'tool'] as const)
      for (const platform of ['linux', 'win32']) {
        const frames = starFrames({ platform, plain: false })
        const widths = new Set<number>()
        for (let t = 15_000; t < 16_000; t += 33) widths.add(lineWidth(draw(state({ phase, received: 1200, lastData: t }), t, 100, { frames })))
        expect(widths.size).toBe(1)
      }
    for (let w = 1; w < 60; w++) expect(lineWidth(draw(state({ phase: 'writing', received: 1200 }), 15_000, w))).toBeLessThanOrEqual(w)
  })
  it('drops tokens, then time, then effort when narrow', () => {
    const at = (w: number, p: WorkState['phase']) => lineText(draw(state({ phase: p, received: 1200, verb: 'Ab' }), 15_000, w))
    expect(at(34, 'writing')).toMatch(/15s • ↓ 1\.2k tokens\)$/)
    expect(at(20, 'writing')).toMatch(/\(15s\)$/)
    expect(at(36, 'thinking')).toMatch(/\(thinking with xhigh effort\)$/)
    expect(at(20, 'thinking')).toBe(`${at(20, 'thinking')[0]} Ab…`)
  })
  it('turns to the warning colour after ten silent seconds and back', () => {
    const w = state({ lastData: 0 })
    const verbColor = (now: number) => draw(w, now, 100, { animation: false })[1]!.style!.fg
    expect(verbColor(9000)).toBe(DARK.shimmer.base)
    expect(verbColor(12_500)).toBe(DARK.warning)
    expect(lineText(draw(w, 12_500))).toContain('可能卡住')
    w.lastData = 12_600
    expect(verbColor(12_700)).toBe(DARK.shimmer.base)
    expect(lineText(draw(state({ phase: 'tool', lastData: 0 }), 60_000))).not.toContain('卡住')
  })
  it('is still without animation, and skips ✳ on Windows', () => {
    const a = draw(state(), 15_000, 100, { animation: false })
    expect(a).toEqual(draw(state(), 15_400, 100, { animation: false }))
    expect(lineText(a)[0]).toBe('✽')
    expect(starFrames({ platform: 'win32', plain: false })).not.toContain('✳')
    expect(starFrames({ platform: 'linux', plain: true })).toEqual(['·', '+', '*', '+'])
    expect(pickVerb({ add: ['X'], remove: [] }, () => 0.999)).toBe('X')
  })
  it('moves only the two strongest levels', () => {
    const moving = (l: string) => effortSpans(l, DARK, levels, l, 0, true).moving
    expect(['low', 'high', 'xhigh', 'max'].map(moving)).toEqual([false, false, true, true])
    expect(moving('max') && effortSpans('max', LIGHT, levels, 'max', 0, false).moving).toBe(false)
  })
  it('formats', () => {
    expect([duration(9400), duration(72_000), duration(7_380_000)]).toEqual(['9s', '1m 12s', '2h 03m'])
    expect([count(950), count(1234), count(48_100), count(1_300_000)]).toEqual(['950', '1.2k', '48k', '1.3M'])
  })
})

describe('slider', () => {
  it('builds its stops from data only', () => {
    expect(stopsFor(info(['low', 'high'], { default: 'high' })).map(s => s.label)).toEqual(['low', 'high', 'supercode'])
    expect(stopsFor(info(['low', 'high'])).map(s => s.label)).toEqual(['默认', 'low', 'high', 'supercode'])
    expect(stopsFor(info(['ultra'], { default: 'ultra', canDisable: true })).map(s => s.label)).toEqual(['关闭', 'ultra', 'supercode'])
    expect(stopsFor(undefined).map(s => s.label)).toEqual(['默认', 'supercode'])
    expect(stopsFor(undefined).every(s => s.value !== 'supercode')).toBe(true)
  })
  it('glides, draws at many widths and finds the nearest stop', () => {
    const s = new Slider(info(['low', 'medium', 'high', 'xhigh', 'max'], { default: 'high' }), undefined, false)
    expect(s.current.label).toBe('high')
    s.select(99, 1000, true)
    expect(s.onSuper).toBe(true)
    expect(s.knob.at(1000)).toBe(2)
    expect(s.knob.at(1075)).toBeGreaterThan(2)
    expect(s.knob.at(1150)).toBe(5)
    for (const w of [24, 30, 50, 80, 200]) {
      const c = ctxFor(w, 4, 5000)
      s.paint(c, true)
      expect(rows(c)[2]).toContain('supercode')
    }
    const c = ctxFor(96, 4, 5000)
    s.paint(c, false)
    const r = rows(c)
    expect(r[1]!.match(/[●◉▲]/g)?.length).toBe(6)
    expect(r[2]).toMatch(/low +medium +high +xhigh +max +┊ +supercode/)
    expect(r[3]).toContain('xhigh + 多 Agent 编排')
    // Levels keep their dusk colours while the track is purple; the scale reaches supercode.
    const fg = (x: number) => c.buf.fg[96 + x]
    const dots = [...r[1]!].flatMap((g, x) => (/[●◉]/.test(g) ? [x] : []))
    expect(dots.map(fg)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'].map(l => effortColor(DARK, s.info, l)))
    expect(new Set(dots.map(fg)).size).toBe(5)
    expect(fg(dots[0]! + 2)).not.toBe(fg(dots[0]!))
    expect(stringWidth(r[0]!)).toBe(96)
    expect(s.nearest(0)).toBe(0)
    expect(s.nearest(95)).toBe(5)
    expect(s.nearest(s.superPoint.x)).toBe(5)
  })
})

describe('editor', () => {
  it('wraps, locates and maps clicks, also with wide characters', () => {
    const t = '你好世界hello world\nx'
    const r = layout(t, 8)
    expect(r.map(x => t.slice(x.start, x.end))).toEqual(['你好世界', 'hello ', 'world', 'x'])
    for (let i = 0; i <= t.length; i++) {
      const { row, col } = locate(t, r, i)
      if (col < 8) expect(offsetAt(t, r, row, col)).toBe(i)
    }
    expect(offsetAt(t, r, 0, 3)).toBe(2)
  })
  it('edits by grapheme, word and line, with undo and history', () => {
    const e = new Editor()
    for (const c of 'ab 👨‍👩‍👧') e.insert(c)
    e.set('ab 👨‍👩‍👧')
    e.backspace()
    expect(e.text).toBe('ab ')
    e.insert('foo bar')
    e.deleteWordLeft()
    expect(e.text).toBe('ab foo ')
    e.yank()
    e.move('home')
    e.deleteToEnd()
    expect(e.text).toBe('')
    e.undo()
    expect(e.text).toBe('ab foo bar')
    expect(e.take()).toBe('ab foo bar')
    e.insert('draft')
    e.recall(-1)
    expect(e.text).toBe('ab foo bar')
    e.recall(1)
    expect(e.text).toBe('draft')
  })
  it('folds long pastes and expands them on sending', () => {
    const e = new Editor()
    const long = Array.from({ length: 40 }, (_, i) => `l${i}`).join('\n')
    e.insert('see ')
    e.paste(long, (n, l) => `[粘贴 #${n} · ${l} 行]`)
    expect(e.text).toBe('see [粘贴 #1 · 40 行]')
    expect(e.expanded()).toBe(`see ${long}`)
    e.backspace()
    expect(e.text).toBe('see ')
  })
})

describe('keyword', () => {
  it.each([
    ['supercode 重构登录', 1], ['请用supercode做', 1], ['Supercode!', 1], ['`supercode`', 0], ['```\nsupercode\n```', 0], ['`open supercode', 0], ['src/supercode/a.ts', 0], ['./supercode', 0], ['supercode.ts', 0], ['mysupercode', 0], ['/supercode', 0], ['supercode-x', 0], ['a supercode. b', 1],
  ])('%s → %i', (t, n) => expect(findKeyword(t).length).toBe(n))
})

describe('completion', () => {
  it('finds the token and ranks', () => {
    expect(tokenAt({ text: '/mo', pos: 3 })).toMatchObject({ kind: 'command', query: 'mo' })
    expect(tokenAt({ text: 'fix @src/a', pos: 10 })).toMatchObject({ kind: 'file', from: 4, query: 'src/a' })
    expect(tokenAt({ text: 'a@b', pos: 3 })).toBeNull()
    expect(fuzzy('app', 'src/app.tsx')).toBeGreaterThan(fuzzy('app', 'src/apple/x.ts'))
    expect(fuzzy('zz', 'abc')).toBe(-1)
  })
})

describe('entries', () => {
  const o: RenderOptions = { width: 40, theme: DARK, now: 12_000, animation: false, hover: false, colors: false, thinking: 'collapsed' }
  const text = (e: Entry, x: Partial<RenderOptions> = {}) => renderEntry(e, { ...o, ...x }).lines.map(l => lineText(l).trimEnd())
  it('shows thinking as one line', () => {
    const live = make.thinking('先看看。所以 token 会立刻被当成过期，然后', 0, 0, true)
    expect(text(live)[0]).toMatch(/^∴ 思考 12s  ….*过期，然后$/)
    const done = make.thinking('a\nb', 0, 12_000)
    expect(text(done)).toEqual(['∴ 思考了 12s ▸'])
    done.open = true
    expect(text(done)).toEqual(['∴ 思考了 12s ▾', '  a', '  b'])
    expect(text(make.thinking('', 0, 3000))).toEqual(['∴ 思考了 3s'])
    expect(text(done, { thinking: 'hidden' })).toEqual([])
    expect(lastThought('Let me look. Then I will fix it')).toBe('Then I will fix it')
    expect(lastThought('**Checking options**\n\ntext\n\n**Planning install**\n\nmore')).toBe('Planning install')
  })
  it('shows tools folded and unfolds them', () => {
    const t: ToolEntry = { v: 0, kind: 'tool', id: '1', name: 'read', label: 'Read', title: 'src/session.ts', state: 'done', t0: 0, result: { type: 'tool_result', id: '1', name: 'read', text: '1\ta\n2\tb', display: { kind: 'summary', text: '读取 2 行' } } }
    expect(text(t)).toEqual(['● Read(src/session.ts)', '  ⎿  读取 2 行 ▸'])
    t.open = true
    expect(text(t).length).toBe(4)
    const err: ToolEntry = { ...t, open: false, result: { type: 'tool_result', id: '1', name: 'read', text: 'File not found', isError: true } }
    expect(text(err)[1]).toBe('  ⎿  File not found')
  })
  it('never lets output control the terminal', () => {
    const t: ToolEntry = { v: 0, kind: 'tool', id: '1', name: 'bash', label: 'Bash', title: 'x\x1b[2J', state: 'done', t0: 0, result: { type: 'tool_result', id: '1', name: 'bash', text: '\x1b]52;c;aGk=\x07hi\x1b[31m' } }
    expect(text(t).join('')).not.toMatch(/[\x00-\x1f]|52;c/)
    expect(new MarkdownView().render('a\x1b]0;t\x07b', 20, DARK).map(lineText)).toEqual(['ab'])
  })
  it('rebuilds a saved session', () => {
    const e = entriesOf({ history: [{ message: { role: 'user', blocks: [{ type: 'text', text: 'q' }, { type: 'text', text: 'secret note', hidden: true }] } }, { message: { role: 'assistant', blocks: [{ type: 'tool_call', id: 'a', name: 'read', input: { path: 'x' } }] } }, { message: { role: 'user', origin: 'reminder', blocks: [{ type: 'tool_result', id: 'a', name: 'read', text: 'r' }] } }, { turnMs: 5 }] }, { describe: () => ({ label: 'Read', title: 'x' }) })
    expect(e.map(x => x.kind)).toEqual(['user', 'tool', 'done'])
    expect(e[0]).toMatchObject({ text: 'q' })
  })
  it('renders Markdown within the width', () => {
    const md = '# T\n\n|很长的表头很长的表头|b|c|\n|-|-|-|\n|1|很长很长很长很长很长很长很长|3|\n\n1. a\n   - b\n\n> 引用\n\n```js\nconst x = 1\n```\n'
    for (const w of [10, 24, 40, 80]) for (const l of new MarkdownView().render(md, w, DARK) as Line[]) expect(lineWidth(l)).toBeLessThanOrEqual(Math.max(w, 8))
  })
})

describe('transcript', () => {
  const make5000 = (n = 5000) => {
    const t = new Transcript()
    t.replace(Array.from({ length: n }, (_, i) => (i % 2 ? make.text(`answer **${i}**\n\n- one\n- two ${'word '.repeat(i % 30)}`) : make.user(`question ${i}`))))
    return t
  }
  const opt = { animation: false, colors: false, thinking: 'collapsed' as const }
  const frame = (t: Transcript, now: number, thinking: RenderOptions['thinking'] = 'expanded', animation = true) => {
    const c = ctxFor(32, 5, now)
    t.paint(c, { ...opt, animation, thinking })
    return c
  }
  it.each(['expanded', 'collapsed'] as const)('keeps %s thinking in reading order across overlapping bursts', thinking => {
    const t = new Transcript()
    const e = t.push<Extract<Entry, { kind: 'thinking' }>>({ kind: 'thinking', text: '甲乙丙丁戊己庚辛', live: true, t0: Date.now(), ms: 0, v: 0 })
    frame(t, 0, thinking)
    e.text += '壬'
    t.touch(e)
    frame(t, 33, thinking)
    for (let now = 66; now <= 700; now += 33) {
      const c = frame(t, now, thinking)
      const end = (thinking === 'expanded' ? 32 : 0) + stringWidth(rows(c)[thinking === 'expanded' ? 1 : 0]!)
      for (let i = end - 2; i > end - 18; i -= 2) expect(luminance(c.buf.fg[i - 2]!)).toBeGreaterThanOrEqual(luminance(c.buf.fg[i]!))
    }
  })
  it('compresses bursts of wrapped reply text without dimming existing letters or building up a backlog', () => {
    const t = new Transcript()
    const e = t.push<Extract<Entry, { kind: 'text' }>>({ kind: 'text', text: '', live: true, v: 0 })
    let previous: number[] = []
    for (let now = 0; now < 400; now += 20) {
      e.text += '流式文字'
      t.touch(e)
      const c = frame(t, now)
      const levels = Array.from(c.buf.fg).filter((_, i) => c.buf.wide[i] === 2).map(luminance)
      expect(levels).toHaveLength(e.text.length)
      expect(levels).toEqual([...levels].sort((a, b) => b - a))
      expect(previous.every((x, i) => levels[i]! >= x)).toBe(true)
      previous = levels
    }
    expect(frame(t, 820).animated).toBe(0)
  })
  it('stagger-fades wide thinking glyphs without fading the clock or restarting on append', () => {
    const t = new Transcript()
    const e = t.push<Extract<Entry, { kind: 'thinking' }>>({ kind: 'thinking', text: '逐字思考', live: true, t0: Date.now(), ms: 0, v: 0 })
    const a = frame(t, 0)
    const b = frame(t, 200)
    expect(a.buf.fg[0]).toBe(DARK.thinking)
    expect(a.buf.fg[34]).not.toBe(DARK.thinking)
    expect(b.buf.fg[34]).not.toBe(a.buf.fg[34])
    expect(b.buf.fg[34]).toBe(b.buf.fg[35])
    expect(b.buf.fg[34]).not.toBe(b.buf.fg[40])
    e.text += '中'
    e.live = false
    t.touch(e)
    const c = frame(t, 510)
    expect(c.buf.fg[34]).toBe(DARK.thinking)
    expect(c.buf.fg[42]).toBe(a.buf.fg[34])
    expect(c.animated).toBeGreaterThan(0)
    const d = frame(t, 1000)
    expect(d.buf.fg[42]).toBe(DARK.thinking)
    expect(d.animated).toBe(0)
    expect(rows(d)).toEqual(rows(c))
  })
  it('keeps the visible end of a rolling preview bright while fading the newest glyph', () => {
    const t = new Transcript()
    const e = t.push<Extract<Entry, { kind: 'thinking' }>>({ kind: 'thinking', text: '这是一个需要滚动查看的长句子', live: true, t0: Date.now(), ms: 0, v: 0 })
    frame(t, 0, 'collapsed')
    e.text += '啊'
    t.touch(e)
    const c = frame(t, 700, 'collapsed')
    expect(rows(c)[0]).toMatch(/句子啊$/)
    const i = stringWidth(rows(c)[0]!) - 2
    expect(c.buf.fg[i]).not.toBe(DARK.thinking)
    expect(c.buf.fg[i - 2]).toBe(DARK.thinking)
  })
  it('finishes a one-frame Markdown stream in the original colours and skips restored history', () => {
    const t = new Transcript()
    const e = t.push<Extract<Entry, { kind: 'text' }>>({ kind: 'text', text: '**hello** 世界', live: true, v: 0 })
    e.live = false
    t.touch(e)
    const a = frame(t, 0)
    const b = frame(t, 700)
    expect(a.buf.fg).not.toEqual(b.buf.fg)
    expect(a.buf.ch).toEqual(b.buf.ch)
    expect(a.buf.attrs).toEqual(b.buf.attrs)
    t.replace([e])
    expect(frame(t, 0).buf.fg).toEqual(b.buf.fg)
    t.push(make.text('another', true))
    expect(frame(t, 0, 'expanded', false).animated).toBe(0)
  })
  it('follows, stops following on scroll, counts new messages, returns', () => {
    const t = make5000(50)
    const c = ctxFor(60, 20)
    t.paint(c, opt)
    expect(rows(c).join('\n')).toContain('two')
    expect(t.scrollTop + 20).toBe(t.total)
    t.scrollBy(-5)
    expect(t.follow).toBe(false)
    const before = ctxFor(60, 20)
    t.paint(before, opt)
    t.push(make.notice('info', 'new one'))
    t.push(make.notice('info', 'new two'))
    const after = ctxFor(60, 20)
    t.paint(after, opt)
    expect(rows(after)).toEqual(rows(before))
    expect(t.unread).toBe(2)
    t.scrollBy(1000)
    expect(t.follow).toBe(true)
    expect(t.unread).toBe(0)
  })
  it('keeps the view still while other entries are measured', () => {
    const t = make5000(2000)
    t.paint(ctxFor(60, 20), opt)
    t.scrollBy(-300)
    const a = ctxFor(60, 20)
    t.paint(a, opt)
    while (t.measureSlice(20));
    const b = ctxFor(60, 20)
    t.paint(b, opt)
    expect(rows(b)).toEqual(rows(a))
    t.toTop()
    const top = ctxFor(60, 20)
    t.paint(top, opt)
    expect(rows(top)[0]).toContain('question 0')
    t.toFraction(1)
    expect(t.follow).toBe(true)
  })
  it('maps rows to entries for clicks and selection', () => {
    const t = new Transcript()
    t.push(make.user('hello'))
    const th = t.push(make.thinking('deep', 0, 1000))
    t.paint(ctxFor(40, 10), opt)
    expect(t.at(1)).toBeNull()
    expect(t.at(2)).toMatchObject({ toggles: true, entry: th })
    expect(lineText(t.row(0)!)).toContain('hello')
    expect(lineText(t.row(2)!)).toContain('思考了')
    t.toggle(th)
    t.paint(ctxFor(40, 10), opt)
    expect(lineText(t.row(3)!)).toContain('deep')
  })
})

describe('clipboard', () => {
  const run = async (env: NodeJS.ProcessEnv, ok: string[], platform: NodeJS.Platform = 'linux') => {
    const calls: string[] = []
    let raw = ''
    const way = await copyText('héllo', { platform, env, write: s => (raw += s), pipe: async c => (calls.push(c), ok.includes(c)) })
    return { way, calls, raw }
  }
  it('uses the right channel', async () => {
    expect((await run({}, ['pbcopy'], 'darwin')).way).toBe('系统剪贴板')
    expect((await run({ WAYLAND_DISPLAY: '1' }, ['wl-copy'])).calls).toEqual(['wl-copy'])
    const ssh = await run({ SSH_TTY: '/dev/x', DISPLAY: ':0' }, ['xclip'])
    expect(ssh).toMatchObject({ way: 'OSC 52', calls: [], raw: `\x1b]52;c;${Buffer.from('héllo').toString('base64')}\x07` })
    const tmux = await run({ SSH_TTY: 'x', TMUX: '1' }, ['tmux'])
    expect(tmux.way).toBe('OSC 52 + tmux buffer')
    expect(tmux.raw).toMatch(/^\x1bPtmux;/)
    expect((await run({}, [])).way).toBe('OSC 52')
  })
})
