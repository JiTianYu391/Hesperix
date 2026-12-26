import path from 'node:path'
import { BRAND } from '../../brand.ts'
import { updateConfig } from '../../core/config.ts'
import type { AgentEvent, TurnResult } from '../../core/events.ts'
import { L } from '../../core/i18n.ts'
import { findKeyword } from '../../core/keyword.ts'
import { Runtime } from '../../core/runtime.ts'
import type { LoadedSession } from '../../core/session.ts'
import { textOf, type Usage, type UserMessage } from '../../core/types.ts'
import type { PermissionAnswer, PermissionMode, PermissionRequest } from '../../permission/engine.ts'
import { displayPath } from '../../permission/paths.ts'
import { errorAdvice, retryTitle } from '../../providers/errors.ts'
import { listFiles } from '../../tools/search.ts'
import { VERSION } from '../../version.ts'
import { ripple, RIPPLE_MS } from '../animation.ts'
import { copyText } from '../clipboard.ts'
import { highlighterReady, loadHighlighter } from '../highlight.ts'
import type { KeyEvent } from '../input.ts'
import type { Screen } from '../screen.ts'
import { themeFor } from '../theme.ts'
import { type Completion, rank, type Suggestion, tokenAt } from './complete.ts'
import { type Dialog, PageDialog, editKey, PermissionDialog, type Question, PickDialog, type PickOptions, PromptDialog, type PromptOptions, SliderDialog } from './dialogs.ts'
import { Editor } from './editor.ts'
import { type Entry, entriesOf, make, type ToolEntry } from './entries.ts'
import { Glow } from './glow.ts'
import { logo } from './logo.ts'
import { Slider } from './slider.ts'
import { Transcript } from './transcript.ts'
import { pickVerb, starFrames, type WorkState } from './working.ts'

export interface Command {
  name: string
  description: string
  /** Shown after the name, e.g. "[level]". */
  args?: string
  /** Usable while the agent works. */
  busy?: boolean
  run(args: string): void | Promise<void>
}
export interface UIOptions {
  cwd: string
  mode?: PermissionMode
  allow?: string[]
  mouse: boolean
  animation: boolean
  onExit(code: number): void
  onRestart(bin: string): void
}

const TYPING_MS = 800

/** State and behaviour of the interface. app.tsx draws it. */
export class UI {
  readonly rt: Runtime
  readonly screen: Screen
  readonly o: UIOptions
  readonly transcript = new Transcript()
  readonly editor = new Editor()
  readonly glow = new Glow()
  readonly frames: string[]
  builtins: Command[] = []
  /** Set once the project's files are loaded. */
  ready = false
  dialogs: Dialog[] = []
  work: WorkState | null = null
  completion: Completion | null = null
  toast: { text: string; until: number } | null = null
  /** Messages waiting for the running turn. */
  queued: UserMessage[] = []
  hover = ''
  animation: boolean
  mouse: boolean
  /** Alt+W: the keyword in the current text is just a word. */
  keywordOff = false
  private updating = false
  private installing = false
  private otherCommands = 0
  private delivering = 0
  private abort: AbortController | null = null
  private live: { thinking?: Entry & { kind: 'thinking' }; text?: Entry & { kind: 'text' }; tools: Map<string, ToolEntry> } = { tools: new Map() }
  private compacting: (Entry & { kind: 'compact' }) | null = null
  private listeners = new Set<() => void>()
  version = 0
  lastTyped = -Infinity
  private lastEsc = 0
  private lastQuit = 0
  private files: { at: number; list: string[] } | null = null
  private dismissed = ''

  constructor(screen: Screen, o: UIOptions) {
    this.screen = screen
    this.o = o
    this.animation = o.animation
    this.mouse = o.mouse
    this.frames = starFrames({ platform: process.platform, plain: process.env.TERM === 'linux' })
    this.rt = new Runtime({ cwd: o.cwd, ask: (r, s) => this.ask(r, s), emit: e => this.onEvent(e), allow: o.allow ?? [], ...(o.mode ? { mode: o.mode } : {}) })
    this.transcript.onChange = () => this.screen.requestFrame()
    this.transcript.onShift = d => this.screen.selection.shift(d)
    screen.onKey = e => this.onKey(e)
    screen.onPaste = t => this.onPaste(t)
    screen.theme = themeFor(this.rt.config.theme)
    screen.onBackground = bg => {
      if ((this.rt.config.theme ?? 'auto') === 'auto') this.setTheme(themeFor(undefined, bg))
    }
    screen.selection.onSelect = t => void this.copy(t)
    this.rt.tasks.subscribe(() => this.refreshLists())
    this.transcript.push(this.logoEntry())
    // The first frame comes first; colouring code can wait.
    setTimeout(() => void loadHighlighter().then(() => this.bump()), 50).unref()
  }

  /** Built-in commands first; files and servers cannot replace them. */
  get commands(): Command[] {
    const own = new Set(this.builtins.map(c => c.name))
    return [
      ...this.builtins,
      ...this.rt.customCommands().filter(c => !own.has(c.name)).map(c => ({ name: c.name, description: c.description, ...(c.args ? { args: c.args } : {}), run: (a: string) => this.custom(`/${c.name}${a ? ` ${a}` : ''}`) })),
    ]
  }
  private async custom(typed: string): Promise<void> {
    if (!this.rt.selected) return this.say(L('先选择一个模型', 'Choose a model first'))
    this.transcript.push(make.user(typed))
    this.transcript.toBottom()
    await this.working(async signal => {
      const m = await this.rt.expand(typed, signal)
      return m && !signal.aborted ? this.rt.run(m, signal) : null
    })
  }

  // --- Rendering glue -----------------------------------------------------

  subscribe = (f: () => void): (() => void) => {
    this.listeners.add(f)
    return () => void this.listeners.delete(f)
  }
  snapshot = (): number => this.version
  bump(): void {
    this.version++
    for (const f of this.listeners) f()
    this.screen.requestFrame()
  }
  get colors(): boolean {
    return highlighterReady()
  }
  get now(): number {
    return this.screen.clock()
  }
  private setTheme(t: Screen['theme']): void {
    this.screen.theme = t
    this.bump()
  }
  applyTheme(): void {
    this.setTheme(themeFor(this.rt.config.theme))
  }
  private logoEntry(): Entry {
    return { v: 0, kind: 'logo', lines: logo({ version: VERSION, cwd: displayPath(this.rt.ws.cwd, '/nowhere') }) }
  }
  say(text: string, ms = 2500): void {
    this.toast = { text, until: Date.now() + ms }
    setTimeout(() => {
      if (this.toast && this.toast.until <= Date.now()) this.toast = null
      this.bump()
    }, ms + 20).unref()
    this.bump()
  }
  notice(level: 'info' | 'warn' | 'error', text: string): void {
    this.transcript.push(make.notice(level, text))
    this.bump()
  }
  page(title: string, content: string | Entry | (() => string), shortcuts = true): PageDialog {
    let last: Entry | undefined
    const entry = () => {
      const value = typeof content === 'function' ? content() : content
      if (typeof value !== 'string') return value
      if (last?.kind !== 'markdown' || last.text !== value) last = make.markdown(value)
      return last
    }
    const page = new PageDialog(title, entry, () => {
      this.dialogs = this.dialogs.filter(d => d !== page)
      this.bump()
    })
    page.shortcuts = shortcuts
    // A slow command (e.g. git diff) may finish after a permission request arrives.
    const at = this.dialogs.findIndex(d => d.kind === 'permission')
    this.dialogs.splice(at < 0 ? this.dialogs.length : at, 0, page)
    this.completion = null
    this.bump()
    return page
  }
  print(markdown: string): void {
    this.transcript.push(make.markdown(markdown))
    this.transcript.toBottom()
    this.bump()
  }
  async copy(text: string): Promise<void> {
    const way = await copyText(text, { platform: process.platform, env: process.env, write: s => this.screen.term.writeRaw(s) })
    this.say(L(`已复制 ${text.length} 字符（${way}）`, `Copied ${text.length} characters (${way})`))
  }

  // --- Dialogs ------------------------------------------------------------

  get dialog(): Dialog | undefined {
    return this.dialogs.at(-1)
  }
  private open<D extends Dialog, R>(build: (done: (r: R) => void) => D, first = false): Promise<R> {
    return new Promise(resolve => {
      const d: D = build(r => {
        this.dialogs = this.dialogs.filter(x => x !== d)
        resolve(r)
        this.bump()
      })
      // Questions from parallel agents wait behind the one on screen.
      if (first) this.dialogs.unshift(d)
      else if (d.kind !== 'permission' && this.dialog?.kind === 'permission') this.dialogs.unshift(d)
      else this.dialogs.push(d)
      this.completion = null
      this.bump()
    })
  }
  /** Something a list on screen may show has changed. */
  refreshLists(): void {
    for (const d of this.dialogs) if (d.kind === 'pick' && d.o.live) d.setItems(d.o.live())
    this.bump()
  }
  pick<T>(o: PickOptions<T>): Promise<T | null> {
    return this.open<PickDialog<T>, T | null>(done => new PickDialog<T>(o, done))
  }
  prompt(o: PromptOptions): Promise<string | null> {
    return this.open<PromptDialog, string | null>(done => new PromptDialog(o, done))
  }
  async confirm(title: string, note?: string): Promise<boolean> {
    return (await this.pick({ title, ...(note ? { note } : {}), items: [{ value: true, label: L('是', 'Yes') }, { value: false, label: L('否', 'No') }] })) === true
  }
  /** A question about something that has to be read in full before it may run. */
  async question(q: Question): Promise<boolean> {
    return (await this.open<PermissionDialog, PermissionAnswer>(done => new PermissionDialog(q, done))).type !== 'deny'
  }
  private async ask(req: PermissionRequest, signal: AbortSignal): Promise<PermissionAnswer> {
    const entry = [...this.live.tools.values()].find(t => t.state === 'running' && `${t.label}(${t.title})` === req.title)
    if (entry) {
      entry.state = 'asking'
      this.transcript.touch(entry)
    }
    const phase = this.work?.phase
    if (this.work) this.work.phase = 'asking'
    let dialog: PermissionDialog | undefined
    const cancel = () => dialog?.cancel()
    signal.addEventListener('abort', cancel, { once: true })
    const a = await this.open<PermissionDialog, PermissionAnswer>(done => (dialog = new PermissionDialog(req, done)), this.dialogs.some(d => d.kind === 'permission'))
    signal.removeEventListener('abort', cancel)
    if (entry && entry.state === 'asking') {
      entry.state = 'running'
      entry.t0 = Date.now()
      this.transcript.touch(entry)
    }
    if (this.work && !this.dialogs.some(d => d.kind === 'permission')) {
      this.work.phase = phase === 'asking' ? 'tool' : (phase ?? 'tool')
      this.work.lastData = Date.now()
    }
    return a
  }

  // --- Agent events -------------------------------------------------------

  private settle(): void {
    const { thinking, text } = this.live
    if (thinking) {
      thinking.live = false
      thinking.ms = Date.now() - thinking.t0
      if (this.work) this.work.thought = { at: Date.now(), ms: thinking.ms }
      this.transcript.touch(thinking)
      delete this.live.thinking
    }
    if (text) {
      text.live = false
      this.transcript.touch(text)
      delete this.live.text
    }
  }
  private discard(): void {
    const { thinking, text, tools } = this.live
    if (thinking) this.transcript.remove(thinking)
    if (text) this.transcript.remove(text)
    for (const [id, t] of tools)
      if (t.state === 'draft') {
        this.transcript.remove(t)
        tools.delete(id)
      }
    delete this.live.thinking
    delete this.live.text
  }

  /** Output tokens of the finished requests of this turn. */
  private counted = 0
  private countTokens(u: Usage): void {
    if (this.work) this.work.received = this.counted + u.output
  }

  private onEvent(e: AgentEvent): void {
    const w = this.work
    if (w && e.type !== 'notice' && e.type !== 'agent') w.lastData = Date.now()
    switch (e.type) {
      case 'request':
        if (w) Object.assign(w, { phase: 'waiting', effort: e.effort ?? this.rt.selected?.info.effort?.default, retry: undefined })
        break
      case 'thinking': {
        if (this.live.text) this.settle()
        const t = (this.live.thinking ??= this.transcript.push(make.thinking('', Date.now(), 0, true) as Entry & { kind: 'thinking' }))
        t.text += e.delta
        this.transcript.touch(t)
        if (w) w.phase = 'thinking'
        break
      }
      case 'text': {
        if (this.live.thinking) this.settle()
        if (!this.live.text && !e.delta.trim()) break
        const t = (this.live.text ??= this.transcript.push(make.text('', true) as Entry & { kind: 'text' }))
        t.text += e.delta
        this.transcript.touch(t)
        if (w) w.phase = 'writing'
        break
      }
      case 'tool_draft': {
        this.settle()
        let t = this.live.tools.get(e.id)
        if (!t) {
          const tool = this.rt.tools().find(x => x.name === e.name)
          t = this.transcript.push<ToolEntry>({ v: 0, kind: 'tool', id: e.id, name: e.name, label: tool?.label ?? e.name, title: '', state: 'draft', t0: Date.now() })
          this.live.tools.set(e.id, t)
        }
        t.chars = e.chars
        this.transcript.touch(t)
        if (w) w.phase = 'writing'
        break
      }
      case 'usage':
        this.countTokens(e.usage)
        break
      case 'assistant':
        this.settle()
        if (e.message.usage) {
          this.countTokens(e.message.usage)
          this.counted = w?.received ?? 0
        }
        if (e.message.stop === 'aborted') this.discard()
        break
      case 'retry':
        this.discard()
        if (w) Object.assign(w, { phase: 'retry', retry: { attempt: e.attempt, max: e.max, until: Date.now() + e.delayMs, why: retryTitle(e.error) } })
        break
      case 'tool_start': {
        let t = this.live.tools.get(e.id)
        if (!t) {
          t = this.transcript.push<ToolEntry>({ v: 0, kind: 'tool', id: e.id, name: e.name, label: e.label, title: e.title, state: 'running', t0: Date.now() })
          this.live.tools.set(e.id, t)
        }
        Object.assign(t, { label: e.label, title: e.title, input: e.input, state: 'running', t0: Date.now() })
        this.transcript.touch(t)
        if (w) w.phase = 'tool'
        break
      }
      case 'tool_progress': {
        const t = this.live.tools.get(e.id)
        if (t) {
          t.progress = e.text
          this.transcript.touch(t)
        }
        break
      }
      case 'tool_end': {
        const t = this.live.tools.get(e.id)
        if (t) {
          Object.assign(t, { state: 'done', result: e.result, ms: e.ms })
          this.transcript.touch(t)
          this.live.tools.delete(e.id)
        }
        break
      }
      case 'agent': {
        const t = this.live.tools.get(e.id)
        if (t && e.event.type === 'tool_start') {
          t.child ??= { calls: 0, last: [] }
          t.child.calls++
          t.child.last.push(`${e.event.label}(${e.event.title})`)
          if (t.child.last.length > 200) t.child.last.shift()
          this.transcript.touch(t)
        }
        break
      }
      case 'steer':
        this.queued.shift()
        this.transcript.push(make.user(e.message.label ?? textOf(e.message)))
        break
      case 'notice':
        this.transcript.push(make.notice(e.level, e.text))
        break
      case 'compact_start':
        this.compacting = this.transcript.push({ v: 0, kind: 'compact', live: true, t0: Date.now() } as Entry & { kind: 'compact' })
        if (w) w.phase = 'compacting'
        break
      case 'compact_end':
        if (this.compacting) {
          if (e.ok) {
            Object.assign(this.compacting, { live: false, summary: e.summary })
            this.transcript.touch(this.compacting)
          } else this.transcript.remove(this.compacting)
          this.compacting = null
        }
        break
      case 'turn_start':
      case 'turn_end':
        break
    }
    this.bump()
  }

  // --- Turns --------------------------------------------------------------

  get busy(): boolean {
    return this.work !== null
  }

  /** Sends what was typed: a command, a message, or an addition to the running turn. */
  submit(): void {
    const raw = this.editor.text
    if (!raw.trim()) return
    if (!this.ready) return this.say(L('正在加载项目配置…', 'Loading the project configuration…'))
    const cmd = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(raw.trim())
    const known = cmd && this.commands.find(c => c.name === cmd[1])
    if (cmd && !known && !raw.trim().slice(1).includes('/')) return this.say(L(`没有 /${cmd[1]} 这个命令，输入 / 查看全部`, `There is no command /${cmd[1]}; type / to see them all`))
    if (known) {
      if (this.busy && !known.busy) return this.say(L(`/${known.name} 要等当前任务结束，或先按 Esc 中断`, `/${known.name} has to wait until the current work ends; Esc interrupts it`))
      const text = this.editor.take()
      this.completion = null
      void this.command(known, text.trim().slice(known.name.length + 1).trim())
      return
    }
    if (!this.rt.selected) {
      this.say(L('先选择一个模型', 'Choose a model first'))
      void this.command(this.commands.find(c => c.name === 'model')!, '')
      return
    }
    const once = !this.keywordOff && findKeyword(raw).length > 0
    const shown = raw
    const text = this.editor.take()
    this.keywordOff = false
    this.completion = null
    void this.deliver(text, shown, once)
  }
  private async deliver(text: string, shown: string, once: boolean): Promise<void> {
    this.delivering++
    try {
      await this.sendMessage(text, shown, once)
    } finally {
      this.delivering--
    }
  }
  private async sendMessage(text: string, shown: string, once: boolean): Promise<void> {
    const m: UserMessage = { ...(await this.rt.message(text)), ...(shown === text ? {} : { label: shown }) }
    if (this.busy) {
      this.queued.push(m)
      this.rt.agent.steer(m)
      this.transcript.toBottom()
      this.bump()
      return
    }
    await this.turn(m, once)
  }

  async upgrade(): Promise<void> {
    if (this.updating) return this.say(L('升级已在进行中', 'Upgrade already in progress'))
    this.updating = true
    try {
      this.say(L('正在检查 npm 更新…', 'Checking npm for updates…'), 180_000)
      const { prepareUpgrade } = await import('../../core/upgrade.ts')
      const upgrade = await prepareUpgrade()
      if (!upgrade) return this.say(L('已是最新版本 ', 'Already up to date · ') + VERSION)
      const occupied = () => this.busy || this.otherCommands || this.delivering || this.rt.tasks.active || this.dialog || this.editor.text || this.queued.length
      if (occupied()) {
        this.say(L('已下载，任务结束且输入框清空后自动升级', 'Downloaded. Waiting for tasks to finish and the input to clear.'), 60_000)
        while (occupied()) await new Promise(r => setTimeout(r, 250))
      }
      this.installing = true
      this.say(L('正在安装，完成后自动重启… ', 'Installing and restarting… ') + upgrade.version, 200_000)
      const bin = await upgrade.install()
      this.o.onRestart(bin)
    } catch (e) {
      this.installing = false
      this.toast = null
      throw e
    } finally {
      if (!this.installing) this.updating = false
    }
  }
  async command(c: Command, args: string): Promise<void> {
    if (this.installing) return
    try {
      if (c.name !== 'upgrade') this.otherCommands++
      await c.run(args)
    } catch (e) {
      this.notice('error', (e as Error).message)
    } finally {
      if (c.name !== 'upgrade') this.otherCommands--
    }
    this.bump()
  }

  async turn(m: UserMessage, supercodeOnce = false): Promise<TurnResult | null> {
    this.transcript.push(make.user(m.label ?? textOf(m)))
    this.transcript.toBottom()
    return this.working(signal => this.rt.run(m, signal, { supercodeOnce }))
  }

  /** Runs something that shows the working line and can be interrupted with Esc. */
  async working(f: (signal: AbortSignal) => Promise<TurnResult | null>): Promise<TurnResult | null> {
    const t0 = Date.now()
    this.abort = new AbortController()
    this.counted = 0
    this.work = { phase: 'waiting', t0, lastData: t0, verb: pickVerb(this.rt.config.verbs) }
    this.bump()
    let r: TurnResult | null = null
    try {
      r = await f(this.abort.signal)
    } catch (e) {
      this.notice('error', (e as Error).message)
    }
    this.settle()
    this.live.tools.clear()
    this.work = null
    this.abort = null
    if (r?.error) {
      const a = errorAdvice(r.error, this.rt.selected?.endpoint.keyUrl)
      this.transcript.push(make.notice('error', `${a.title}${L('：', ': ')}${r.error.message}${a.hint ? `\n${a.hint}` : ''}`))
    }
    if (r?.reason === 'aborted') this.transcript.push(make.notice('warn', L('已中断', 'Interrupted')))
    if (r) this.transcript.push(make.done(Date.now() - t0))
    // Whatever could not be delivered goes back into the input box.
    const rest = this.rt.agent.takeQueued()
    if (rest.length) this.editor.set([...rest.map(m => m.label ?? textOf(m)), this.editor.text].filter(Boolean).join('\n'))
    this.queued = []
    this.bump()
    return r
  }
  interrupt(): boolean {
    if (!this.abort || this.abort.signal.aborted) return false
    this.abort.abort()
    return true
  }

  clear(): void {
    this.rt.newSession()
    this.transcript.replace([this.logoEntry()])
    this.bump()
  }
  showSession(s: LoadedSession): void {
    const tools = this.rt.tools()
    this.transcript.replace([
      this.logoEntry(),
      ...entriesOf(s, {
        describe(name, input) {
          const t = tools.find(x => x.name === name)
          try {
            return { label: t?.label ?? name, title: t ? t.title(t.parse(input)) : '' }
          } catch {
            return { label: t?.label ?? name, title: '' }
          }
        },
      }),
    ])
    this.editor.history = s.history.flatMap(h => (h.message?.role === 'user' && (h.message.origin ?? 'user') === 'user' ? [textOf(h.message)] : [])).filter(Boolean)
    this.bump()
  }

  // --- Effort and supercode -----------------------------------------------

  get rich(): boolean {
    return this.animation && this.screen.term.depth !== 'none' && this.screen.term.depth !== '16'
  }
  private playRipple(origin: { x: number; y: number }): void {
    this.screen.addEffect((b, t, th) => ripple(b, t, origin, th, this.screen.term.depth), RIPPLE_MS)
  }
  /** Lights the frames; the ripple starts at `origin` when one is given. */
  private light(origin?: { x: number; y: number }): void {
    if (this.rich && origin) {
      this.glow.enable(this.now, origin)
      this.playRipple(origin)
    } else this.glow.enable(this.now)
  }
  cursor = { x: 0, y: 0 }

  setSupercode(on: boolean): void {
    if (on === this.rt.supercode) return
    this.rt.setSupercode(on)
    if (on) this.light(this.cursor)
    else this.glow.disable(this.now, this.rich)
    this.bump()
  }

  async slider(): Promise<void> {
    const { rt } = this
    if (!rt.selected) throw new Error(L('先选择一个模型', 'Choose a model first'))
    const before = { effort: rt.effort, supercode: rt.supercode }
    const s = new Slider(rt.selected.info.effort, rt.effort, rt.supercode)
    const select = (i: number) => {
      const was = s.onSuper
      if (!s.select(i, this.now, this.animation)) return
      if (s.onSuper && !was) {
        const first = !s.rippled
        s.rippled = true
        this.light(first ? s.superPoint : undefined)
      } else if (!s.onSuper && was) this.glow.disable(this.now, this.rich)
      this.bump()
    }
    const ok = await this.open<SliderDialog, boolean>(done => Object.assign(new SliderDialog(s, select, done), { cost: rt.switchCost() }))
    if (!ok) {
      if (before.supercode) this.glow.enable(this.now)
      else this.glow.disable(this.now, this.rich)
      return
    }
    if (s.onSuper) {
      rt.setSupercode(true)
      this.say(L(`${BRAND.mode.name} 已开启（${s.actual}）`, `${BRAND.mode.name} is on (${s.actual})`))
    } else if (s.current.value !== before.effort || before.supercode) {
      rt.setEffort(s.current.value)
      this.say(L(`思考强度：${s.current.label}`, `Effort: ${s.current.label}`))
    }
  }

  // --- Completion ---------------------------------------------------------

  private async complete(): Promise<void> {
    const tok = tokenAt(this.editor)
    const key = tok ? `${tok.kind}:${tok.from}:${tok.query}` : ''
    if (!tok || this.dismissed === key) {
      this.completion = null
      return this.bump()
    }
    let items: Suggestion[]
    if (tok.kind === 'command') items = rank(tok.query, this.commands, c => c.name, 50).map(c => ({ label: `/${c.name}${c.args ? ` ${c.args}` : ''}`, detail: c.description, insert: `/${c.name}${c.args ? ' ' : ''}` }))
    else {
      if (!this.files || Date.now() - this.files.at > 5000) {
        const list = await listFiles(this.rt.ws.cwd).catch(() => [])
        const dirs = new Set<string>()
        for (const f of list) for (let d = path.dirname(f); d !== '.'; d = path.dirname(d)) dirs.add(`${d}/`)
        const remote = (this.rt.mcp?.servers ?? []).flatMap(s => s.resources.map(r => `${s.config.name}:${r.uri}`))
        this.files = { at: Date.now(), list: [...list, ...dirs, ...remote] }
        // The user may have typed on meanwhile.
        const again = tokenAt(this.editor)
        if (!again || `${again.kind}:${again.from}:${again.query}` !== key) return this.complete()
      }
      items = rank(tok.query, this.files.list, f => f, 50).map(f => ({ label: f, insert: `@${/\s/.test(f) ? `"${f}"` : f}${f.endsWith('/') ? '' : ' '}` }))
    }
    this.completion = items.length ? { kind: tok.kind, from: tok.from, to: tok.to, items, index: 0, hover: -1, scroll: 0 } : null
    this.bump()
  }
  accept(i: number): void {
    const c = this.completion
    const it = c?.items[i]
    if (!c || !it) return
    this.editor.replace(c.from, c.to, it.insert)
    this.completion = null
    if (it.insert.endsWith('/')) void this.complete()
    this.bump()
  }

  // --- Input --------------------------------------------------------------

  /** Row width of the text in the input box, set while drawing. */
  inputWidth = 40

  private onPaste(text: string): void {
    if (this.installing) return
    const d = this.dialog
    const clean = text.replace(/\r\n?/g, '\n')
    if (d) {
      if (d.kind === 'prompt' || d.kind === 'permission') d.onPaste(clean)
      else if (d.kind === 'pick' && d.o.filter) d.query += clean.trim()
      return this.bump()
    }
    this.lastTyped = Date.now()
    this.editor.paste(clean, (n, lines) => L(`[粘贴 #${n} · ${lines} 行]`, `[Pasted #${n} · ${lines} lines]`))
    void this.complete()
  }

  private quit(): void {
    if (Date.now() - this.lastQuit < 1500) return this.o.onExit(0)
    this.lastQuit = Date.now()
    this.say(L('再按一次 Ctrl+C 退出', 'Press Ctrl+C again to exit'), 1500)
  }

  private onKey(e: KeyEvent): void {
    if (this.installing) return
    this.handleKey(e)
    this.bump()
  }
  private handleKey(e: KeyEvent): void {
    const k = `${e.ctrl ? 'ctrl+' : ''}${e.alt ? 'alt+' : ''}${e.shift ? 'shift+' : ''}${e.name}`
    const { editor: ed, transcript: tr } = this
    if (this.screen.selection.active) this.screen.selection.clear()
    const page = Math.max(1, tr.viewHeight - 2)
    if (k === 'ctrl+l') return this.screen.term.invalidate()
    const d = this.dialog
    if (d) {
      if (k === 'ctrl+c') {
        if (d.kind === 'permission') this.interrupt()
        return d.cancel()
      }
      if (d.kind === 'page' && !d.copy && d.shortcuts && e.text?.startsWith('/') && !ed.text) {
        d.cancel()
        this.editor.insert(e.text)
        void this.complete()
        return
      }
      // A question that pops up mid-sentence must not swallow the keys as an answer.
      const typing = d.kind === 'permission' && Date.now() - this.lastTyped < TYPING_MS && !!e.text
      if (!typing) {
        if (d.onKey(e)) return
        if (k === 'ctrl+home') return tr.toTop()
        if (k === 'ctrl+end') return tr.toBottom()
        return
      }
    }
    switch (k) {
      case 'pageup': return tr.scrollBy(-page)
      case 'pagedown': return tr.scrollBy(page)
      case 'shift+up': return tr.scrollBy(-1)
      case 'shift+down': return tr.scrollBy(1)
      case 'ctrl+home': return tr.toTop()
      case 'ctrl+end': return tr.toBottom()
      case 'shift+tab': {
        const m = this.rt.cycleMode()
        return this.say(L(`权限模式：${m}`, `Permission mode: ${m}`))
      }
      case 'ctrl+o': {
        const last = tr.entries.findLast(x => (x.kind === 'thinking' && x.text.trim() && !x.live) || (x.kind === 'tool' && x.state === 'done'))
        if (last) tr.toggle(last)
        return
      }
      case 'alt+w':
        if (findKeyword(ed.text).length) this.keywordOff = !this.keywordOff
        return
      case 'ctrl+c':
        if (this.interrupt()) return
        if (ed.text) {
          ed.set('')
          this.completion = null
          return
        }
        return this.quit()
      case 'ctrl+d':
        if (!ed.text) return this.o.onExit(0)
        break
      case 'escape': {
        const c = this.completion
        if (c) {
          const t = tokenAt(ed)
          this.dismissed = t ? `${t.kind}:${t.from}:${t.query}` : ''
          this.completion = null
          return
        }
        if (this.interrupt()) return
        if (Date.now() - this.lastEsc < 600 && ed.text) ed.set('')
        this.lastEsc = Date.now()
        return
      }
    }
    const c = this.completion
    if (c) {
      const n = c.items.length
      if (k === 'up') return void (c.index = (c.index + n - 1) % n)
      if (k === 'down') return void (c.index = (c.index + 1) % n)
      if (k === 'tab') return this.accept(c.index)
      if (k === 'enter') {
        const it = c.items[c.index]!
        const typed = ed.text.slice(c.from, c.to)
        if (it.insert.trim() !== typed) {
          this.accept(c.index)
          // A command without arguments runs right away.
          if (c.kind === 'file' || it.insert.endsWith(' ')) return
        }
        this.completion = null
        return this.submit()
      }
    }
    if (k === 'shift+enter' || k === 'alt+enter' || k === 'ctrl+j' || k === 'ctrl+enter') ed.insert('\n')
    else if (k === 'enter') {
      if (ed.text[ed.pos - 1] === '\\') ed.replace(ed.pos - 1, ed.pos, '\n')
      else return this.submit()
    } else if (k === 'up') {
      if (!ed.vertical(-1, this.inputWidth)) ed.recall(-1)
      return
    } else if (k === 'down') {
      if (!ed.vertical(1, this.inputWidth)) ed.recall(1)
      return
    } else if (k === 'tab') return void this.complete()
    else if (!editKey(ed, e)) return
    this.lastTyped = Date.now()
    if (!findKeyword(ed.text).length) this.keywordOff = false
    void this.complete()
  }

  toggleMouse(on = !this.mouse): void {
    this.mouse = on
    this.screen.term.setMouse(on)
    this.rt.config = updateConfig(c => void (c.mouse = on))
  }
}
