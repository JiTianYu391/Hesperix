import type { ReactNode } from 'react'
import { performance } from 'node:perf_hooks'
import { Direction } from 'yoga-layout'
import { CellBuffer, type Rect } from './buffer.ts'
import { type InputEvent, type KeyEvent, type MouseInput } from './input.ts'
import { HostNode, type NodeMouseEvent, type PaintContext, type SelectableRegion } from './node.ts'
import { createRoot } from './reconciler.ts'
import { Selection } from './selection.ts'
import type { Terminal } from './terminal.ts'
import { DARK, type Theme } from './theme.ts'

const FRAME_MS = 1000 / 30
export type Effect = (buf: CellBuffer, elapsed: number, theme: Theme) => CellBuffer

interface RunningEffect {
  start: number
  duration: number
  run: Effect
  onEnd?: (() => void) | undefined
}

export interface FrameStats {
  frames: number
  dropped: number
  lastMs: number
}

/** Ties React, yoga, painting, effects, mouse dispatch and selection together. */
export class Screen {
  readonly term: Terminal
  readonly node = new HostNode('h-box', {})
  theme: Theme = DARK
  readonly selection: Selection
  readonly stats: FrameStats = { frames: 0, dropped: 0, lastMs: 0 }
  onKey: (e: KeyEvent) => void = () => {}
  onPaste: (text: string) => void = () => {}
  onBackground: (bg: { r: number; g: number; b: number }) => void = () => {}
  onResize: () => void = () => {}
  /** Lets tests drive time. */
  clock: () => number = () => performance.now()

  private root
  private frame = new CellBuffer(0, 0)
  private timer: NodeJS.Timeout | null = null
  private timerAt = Infinity
  private lastFrame = -Infinity
  private effects: RunningEffect[] = []
  private capture: HostNode | null = null
  private hovered: HostNode[] = []
  private lastClick = { t: -Infinity, x: -1, y: -1, n: 0 }
  private regions: SelectableRegion[] = []
  private running = false

  constructor(term: Terminal, onError: (e: unknown) => void) {
    this.term = term
    this.root = createRoot({ node: this.node, onCommit: () => this.requestFrame() }, onError)
    this.selection = new Selection(() => this.requestFrame())
    term.onInput = e => this.handleInput(e)
    term.onResize = () => {
      this.root.flush(() => this.onResize())
      this.renderNow()
    }
    term.onDrain = () => this.requestFrame()
  }

  get width(): number {
    return this.term.columns
  }
  get height(): number {
    return this.term.rows
  }

  start(el: ReactNode): void {
    this.running = true
    this.term.start()
    this.root.render(el)
    this.requestFrame()
  }

  stop(): void {
    this.running = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.root.unmount()
    this.term.stop()
  }

  flush<T>(fn: () => T): T {
    return this.root.flush(fn)
  }

  /** Plays a post-processing effect on top of every frame until it ends. */
  addEffect(run: Effect, duration: number, onEnd?: () => void): void {
    this.effects.push({ start: this.clock(), duration, run, onEnd })
    this.requestFrame()
  }

  requestFrame(delay = 0): void {
    if (!this.running) return
    const now = this.clock()
    const at = Math.max(now + delay, this.lastFrame + (delay ? FRAME_MS : 8))
    if (this.timer && at >= this.timerAt - 1) return
    if (this.timer) clearTimeout(this.timer)
    this.timerAt = at
    this.timer = setTimeout(() => {
      this.timer = null
      this.timerAt = Infinity
      this.renderNow()
    }, Math.max(0, at - now))
  }

  /** True while a redraw timer is armed; false when idle. */
  get hasPendingFrame(): boolean {
    return this.timer !== null
  }

  renderNow(): void {
    if (!this.running) return
    if (this.term.backpressure) {
      // The drain handler asks for a fresh frame; stale ones are never queued.
      this.stats.dropped++
      return
    }
    const t0 = performance.now()
    const now = this.clock()
    this.lastFrame = now
    const { buf, cursor, nextIn } = this.compose(now)
    this.term.draw(buf, cursor)
    this.stats.frames++
    this.stats.lastMs = performance.now() - t0
    if (nextIn !== Infinity) this.requestFrame(Math.max(FRAME_MS, nextIn))
  }

  /** Builds one frame without touching the terminal. */
  compose(now: number): { buf: CellBuffer; cursor: { x: number; y: number } | null; nextIn: number } {
    const { width: w, height: h } = this
    if (this.frame.width !== w || this.frame.height !== h) this.frame = new CellBuffer(w, h)
    const buf = this.frame
    buf.clear()
    this.node.yoga.setWidth(w)
    this.node.yoga.setHeight(h)
    this.node.yoga.calculateLayout(w, h, Direction.LTR)
    const full: Rect = { x: 0, y: 0, w, h }
    this.node.place(0, 0, full)
    let nextIn = Infinity
    let cursor: { x: number; y: number } | null = null
    this.regions = []
    const ctx: PaintContext = {
      buf, rect: full, clip: full, theme: this.theme, now,
      animate: (ms = FRAME_MS) => {
        nextIn = Math.min(nextIn, ms)
      },
      setCursor: (x, y) => {
        cursor = x >= 0 && y >= 0 && x < w && y < h ? { x, y } : null
      },
      selectable: r => this.regions.push(r),
    }
    this.node.paint(ctx)
    this.selection.paint(buf, this.regions, this.theme)
    this.effects = this.effects.filter(e => {
      const elapsed = now - e.start
      if (elapsed >= e.duration) {
        if (e.onEnd) queueMicrotask(e.onEnd)
        return false
      }
      e.run(buf, elapsed, this.theme)
      nextIn = 0
      return true
    })
    return { buf, cursor, nextIn }
  }

  private handleInput(e: InputEvent): void {
    this.root.flush(() => {
      if (e.type === 'key') this.onKey(e)
      else if (e.type === 'paste') this.onPaste(e.text)
      else if (e.type === 'mouse') this.handleMouse(e)
      else if (e.type === 'background') this.onBackground(e)
    })
    this.requestFrame()
  }

  private event(n: HostNode, input: MouseInput, clicks: number, stop: () => void): NodeMouseEvent {
    return { input, x: input.x - n.rect.x, y: input.y - n.rect.y, rect: n.rect, clicks, stop }
  }

  private bubble(from: HostNode | null, prop: 'onClick' | 'onMouseDown' | 'onWheel' | 'onMove', e: MouseInput, clicks = 1): boolean {
    let stopped = false
    for (let n = from; n && !stopped; n = n.parent) {
      const f = n.props[prop]
      if (!f) continue
      f(this.event(n, e, clicks, () => {
        stopped = true
      }))
      if (prop === 'onClick' || prop === 'onWheel') return true
    }
    return stopped
  }

  private handleMouse(e: MouseInput): void {
    if (!this.term.mouse || e.shift) return
    const target = this.node.hit(e.x, e.y)
    if (e.action === 'wheel') {
      this.bubble(target, 'onWheel', e)
      return
    }
    this.updateHover(target)
    if (e.action === 'move') {
      this.bubble(target, 'onMove', e)
      return
    }
    if (e.button === 'right') {
      if (e.action === 'down') this.selection.press(e, this.regions, 1)
      else if (e.action === 'drag') this.selection.drag(e, this.regions)
      else this.selection.release(this.regions)
      return
    }
    if (e.button !== 'left') return
    if (e.action === 'down') {
      const c = this.lastClick
      const t = this.clock()
      const same = t - c.t < 400 && c.x === e.x && c.y === e.y
      this.lastClick = { t, x: e.x, y: e.y, n: same ? (c.n % 3) + 1 : 1 }
      this.capture = target
      while (this.capture && !this.capture.props.onDrag) this.capture = this.capture.parent
      this.bubble(target, 'onMouseDown', e, this.lastClick.n)
      if (!this.capture) this.selection.press(e, this.regions, this.lastClick.n)
      return
    }
    if (this.capture) {
      const n = this.capture
      const ev = this.event(n, e, 1, () => {})
      if (e.action === 'drag') n.props.onDrag!(ev)
      else {
        this.capture = null
        n.props.onDragEnd?.(ev)
        if (this.isClick(e)) this.bubble(target, 'onClick', e, this.lastClick.n)
      }
      return
    }
    if (e.action === 'drag') this.selection.drag(e, this.regions)
    else {
      const selected = this.selection.release(this.regions)
      if (!selected && this.isClick(e)) this.bubble(target, 'onClick', e, this.lastClick.n)
    }
  }

  private isClick = (e: MouseInput) => e.x === this.lastClick.x && e.y === this.lastClick.y

  private updateHover(target: HostNode | null): void {
    const chain: HostNode[] = []
    for (let n = target; n; n = n.parent) if (n.props.onHover) chain.push(n)
    for (const n of this.hovered) if (!chain.includes(n)) n.props.onHover?.(false)
    for (const n of chain) if (!this.hovered.includes(n)) n.props.onHover?.(true)
    this.hovered = chain
  }
}
