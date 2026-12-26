import { L } from '../../core/i18n.ts'
import type { PermissionAnswer, PermissionRequest } from '../../permission/engine.ts'
import type { KeyEvent } from '../input.ts'
import type { Line } from '../spans.ts'
import { Editor } from './editor.ts'
import type { Slider } from './slider.ts'

export interface PickItem<T = unknown> {
  value: T
  label: string
  /** Dim text after the label. */
  detail?: string
  /** Right-aligned text. */
  right?: string
  group?: string
  /** Shown in the footer while selected, e.g. the raw model ID. */
  hint?: string
  search?: string
  disabled?: boolean
}
export interface PickOptions<T> {
  title: string
  items: PickItem<T>[]
  filter?: boolean
  note?: string
  /** Extra keys, e.g. { 'ctrl+r': refresh }. */
  keys?: { key: string; label: string; run: (item: PickItem<T> | undefined, d: PickDialog<T>) => void }[]
  initial?: number
  /** Rebuilds the items when something outside the dialog has changed. */
  live?: () => PickItem<T>[]
  /** Overrides what Enter does; returning false keeps the dialog open. */
  onEnter?: (item: PickItem<T>, d: PickDialog<T>) => boolean
}

const keyName = (e: KeyEvent): string => `${e.ctrl ? 'ctrl+' : ''}${e.alt ? 'alt+' : ''}${e.shift && !e.ctrl && /^[a-z]$/.test(e.name) ? e.name.toUpperCase() : e.name}`

/** A searchable list. Holds state only; drawing lives in app.tsx. */
export class PickDialog<T = unknown> {
  readonly kind = 'pick'
  o: PickOptions<T>
  query = ''
  index = 0
  scroll = 0
  hover = -1
  busy = ''
  rows = 10
  private done: (v: T | null) => void
  constructor(o: PickOptions<T>, done: (v: T | null) => void) {
    this.o = o
    this.done = done
    this.index = Math.max(0, o.initial ?? 0)
  }
  get visible(): PickItem<T>[] {
    const q = this.query.toLowerCase().split(/\s+/).filter(Boolean)
    return q.length ? this.o.items.filter(i => q.every(w => `${i.label} ${i.search ?? ''} ${i.hint ?? ''} ${i.group ?? ''}`.toLowerCase().includes(w))) : this.o.items
  }
  get current(): PickItem<T> | undefined {
    return this.visible[this.index]
  }
  setItems(items: PickItem<T>[]): void {
    this.o = { ...this.o, items }
    this.index = Math.min(this.index, Math.max(0, this.visible.length - 1))
  }
  move(d: number): void {
    const n = this.visible.length
    if (n) this.index = Math.abs(d) === 1 ? (this.index + d + n) % n : Math.max(0, Math.min(n - 1, this.index + d))
  }
  choose(i = this.index): void {
    const it = this.visible[i]
    if (!it || it.disabled) return
    this.index = i
    if (this.o.onEnter && !this.o.onEnter(it, this)) return
    this.done(it.value)
  }
  cancel(): void {
    this.done(null)
  }
  finish(v: T | null): void {
    this.done(v)
  }
  onKey(e: KeyEvent): boolean {
    const extra = this.o.keys?.find(k => k.key === keyName(e))
    if (extra) extra.run(this.current, this)
    else if (e.name === 'up' || (e.ctrl && e.name === 'p')) this.move(-1)
    else if (e.name === 'down' || (e.ctrl && e.name === 'n')) this.move(1)
    else if (e.name === 'pageup') this.move(-Math.max(2, this.rows))
    else if (e.name === 'pagedown') this.move(Math.max(2, this.rows))
    else if (e.name === 'enter') this.choose()
    else if (e.name === 'escape') {
      if (this.query) {
        this.query = ''
        this.index = 0
      } else this.cancel()
    } else if (e.ctrl || e.alt) return false
    else if (this.o.filter && e.name === 'backspace') {
      this.query = this.query.slice(0, -1)
      this.index = 0
    } else if (this.o.filter && e.text) {
      this.query += e.text
      this.index = 0
    } else if (!this.o.filter && e.text && /^[1-9]$/.test(e.text) && Number(e.text) <= this.visible.length) this.choose(Number(e.text) - 1)
    else return false
    return true
  }
}

export interface PromptOptions {
  title: string
  note?: string
  mask?: boolean
  placeholder?: string
  initial?: string
  /** Returns a problem to show, or nothing when the value is fine. */
  check?: (v: string) => string | undefined
}
export class PromptDialog {
  readonly kind = 'prompt'
  readonly o: PromptOptions
  readonly editor = new Editor()
  problem = ''
  busy = ''
  private done: (v: string | null) => void
  constructor(o: PromptOptions, done: (v: string | null) => void) {
    this.o = o
    this.done = done
    if (o.initial) this.editor.set(o.initial)
  }
  cancel(): void {
    this.done(null)
  }
  onKey(e: KeyEvent): boolean {
    if (e.name === 'escape') this.cancel()
    else if (e.name === 'enter') {
      const v = this.editor.text.trim()
      this.problem = this.o.check?.(v) ?? ''
      if (!this.problem) this.done(v)
    } else {
      this.problem = ''
      return editKey(this.editor, e)
    }
    return true
  }
  onPaste(s: string): void {
    this.problem = ''
    this.editor.insert(s.replace(/[\r\n]+/g, '').trim())
  }
}

/** Editing keys shared by every text field. */
export function editKey(ed: Editor, e: KeyEvent): boolean {
  const k = keyName(e)
  switch (k) {
    case 'left': case 'ctrl+b': ed.move('left'); return true
    case 'right': case 'ctrl+f': ed.move('right'); return true
    case 'ctrl+left': case 'alt+left': case 'alt+b': ed.move('wordLeft'); return true
    case 'ctrl+right': case 'alt+right': case 'alt+f': ed.move('wordRight'); return true
    case 'home': case 'ctrl+a': ed.move('home'); return true
    case 'end': case 'ctrl+e': ed.move('end'); return true
    case 'backspace': case 'ctrl+h': ed.backspace(); return true
    case 'delete': ed.delete(); return true
    case 'ctrl+d': if (!ed.text) return false; ed.delete(); return true
    case 'ctrl+w': case 'alt+backspace': case 'ctrl+backspace': ed.deleteWordLeft(); return true
    case 'alt+d': case 'ctrl+delete': ed.deleteWordRight(); return true
    case 'ctrl+u': ed.deleteToStart(); return true
    case 'ctrl+k': ed.deleteToEnd(); return true
    case 'ctrl+y': ed.yank(); return true
    case 'ctrl+z': case 'ctrl+_': ed.undo(); return true
  }
  if (e.text && !e.ctrl && !e.alt) {
    ed.insert(e.text)
    return true
  }
  return false
}

/** Turns the permission dialog into a plain yes/no question with a scrollable text. */
export interface Question {
  heading: string
  title: string
  note?: string
  detail: string
  yes: string
  no: string
}
export class PermissionDialog {
  readonly kind = 'permission'
  readonly req: PermissionRequest
  readonly question: Question | undefined
  index = 0
  hover = -1
  scroll = 0
  /** Rows and visible rows of the detail, set while drawing. */
  size = { rows: 0, view: 1 }
  reason: Editor | null = null
  cache: { key: string; lines: Line[] } | null = null
  private done: (a: PermissionAnswer) => void
  constructor(req: PermissionRequest | Question, done: (a: PermissionAnswer) => void) {
    if ('yes' in req) {
      this.question = req
      this.req = { tool: '', title: req.title, access: { kind: 'none' }, detail: req.detail, ...(req.note ? { reason: req.note } : {}) }
    } else this.req = req
    this.done = done
  }
  get options(): { id: 'once' | 'always' | 'deny'; label: string }[] {
    if (this.question) return [{ id: 'once', label: this.question.yes }, { id: 'deny', label: this.question.no }]
    return [
      { id: 'once', label: L('允许一次', 'Allow once') },
      ...(this.req.always ? [{ id: 'always' as const, label: L(`本项目始终允许：${this.req.always.label}`, `Always allow in this project: ${this.req.always.label}`) }] : []),
      { id: 'deny', label: L('拒绝并说明原因', 'Decline and say why') },
    ]
  }
  scrollBy(d: number): void {
    this.scroll = Math.max(0, Math.min(Math.max(0, this.size.rows - this.size.view), this.scroll + d))
  }
  choose(i: number): void {
    const o = this.options[i]
    if (!o) return
    this.index = i
    if (o.id === 'deny' && !this.question) this.reason ??= new Editor()
    else this.done({ type: o.id })
  }
  cancel(): void {
    this.done({ type: 'deny' })
  }
  onPaste(s: string): void {
    this.reason?.insert(s)
  }
  onKey(e: KeyEvent): boolean {
    if (this.reason) {
      if (e.name === 'escape') this.reason = null
      else if (e.name === 'enter') this.done({ type: 'deny', reason: this.reason.text })
      else return editKey(this.reason, e)
      return true
    }
    const n = this.options.length
    if (e.name === 'up') this.index = (this.index + n - 1) % n
    else if (e.name === 'down' || e.name === 'tab') this.index = (this.index + 1) % n
    else if (e.name === 'enter') this.choose(this.index)
    else if (e.name === 'escape') this.cancel()
    else if (e.name === 'pageup') this.scrollBy(-this.size.view + 1)
    else if (e.name === 'pagedown') this.scrollBy(this.size.view - 1)
    else if (e.text && /^[1-9]$/.test(e.text)) this.choose(Number(e.text) - 1)
    else if (e.text === 'y') this.choose(0)
    else if (e.text === 'n') this.choose(n - 1)
    else return false
    return true
  }
}

export class SliderDialog {
  readonly kind = 'slider'
  readonly slider: Slider
  /** Where the knob stood at first, and what moving it costs. */
  readonly first: number
  cost: string | undefined
  readonly done: (confirmed: boolean) => void
  readonly select: (i: number) => void
  constructor(slider: Slider, select: (i: number) => void, done: (confirmed: boolean) => void) {
    this.slider = slider
    this.first = slider.index
    this.select = select
    this.done = done
  }
  cancel(): void {
    this.done(false)
  }
  onKey(e: KeyEvent): boolean {
    const s = this.slider
    if (e.name === 'left' || e.text === 'h') this.select(s.index - 1)
    else if (e.name === 'right' || e.text === 'l') this.select(s.index + 1)
    else if (e.name === 'home') this.select(0)
    else if (e.name === 'end') this.select(s.stops.length - 1)
    else if (e.name === 'enter') this.done(true)
    else if (e.name === 'escape') this.done(false)
    else return false
    return true
  }
}

export class PageDialog {
  readonly kind = 'page'
  compact = false
  shortcuts = true
  copy?: () => void
  closed: Promise<void>
  scroll = 0
  rows = 0
  height = 1
  title: string
  entry: () => import('./entries.ts').Entry
  cancel!: () => void
  constructor(title: string, entry: PageDialog['entry'], cancel: () => void) {
    this.title = title
    this.entry = entry
    this.closed = new Promise(resolve => {
      this.cancel = () => { cancel(); resolve() }
    })
  }
  move(n: number) {
    this.scroll = Math.max(0, Math.min(this.rows - this.height, this.scroll + n))
  }
  onKey(e: KeyEvent): boolean {
    if (this.copy && e.text === 'c') { this.copy(); return true }
    const page = Math.max(1, this.height - 1)
    if (e.name === 'escape' || e.name === 'enter' || e.text === 'q') this.cancel()
    else if (e.name === 'home') this.move(-this.rows)
    else if (e.name === 'end') this.move(this.rows)
    else if (e.name === 'up') this.move(-1)
    else if (e.name === 'down') this.move(1)
    else if (e.name === 'pageup') this.move(-page)
    else if (e.name === 'pagedown') this.move(page)
    else return false
    return true
  }
}

export type Dialog = PageDialog | PickDialog<any> | PromptDialog | PermissionDialog | SliderDialog
