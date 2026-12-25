import type { ReadStream, WriteStream } from 'node:tty'
import type { CellBuffer } from './buffer.ts'
import { type ColorDepth, detectColorDepth } from './color.ts'
import { diffFrames } from './diff.ts'
import { type InputEvent, InputParser } from './input.ts'

const ENTER = '\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[?1004h\x1b[>1u'
const MOUSE_ON = '\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h'
const MOUSE_OFF = '\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l'
/** Undoes everything ENTER and MOUSE_ON did; safe to send twice. */
export const RESTORE = `\x1b[?2026l${MOUSE_OFF}\x1b[<u\x1b[?1004l\x1b[?2004l\x1b[0m\x1b[0 q\x1b[?25h\x1b[?1049l`

export interface TerminalOptions {
  stdin?: ReadStream
  stdout?: WriteStream
  mouse?: boolean
  depth?: ColorDepth
}

/** Owns raw mode, the alternate screen and mouse reporting, and guarantees they are undone. */
export class Terminal {
  readonly stdin: ReadStream
  readonly stdout: WriteStream
  depth: ColorDepth
  mouse: boolean
  private parser = new InputParser()
  private escTimer: NodeJS.Timeout | undefined
  private prev: CellBuffer | null = null
  private active = false
  private sync = false
  private blocked = false
  private lastCursor = ''
  onInput: (e: InputEvent) => void = () => {}
  onResize: () => void = () => {}
  onDrain: () => void = () => {}
  /** Runs before the process exits because of a signal or a crash. */
  onFatal: (reason: string, error?: unknown) => void = () => {}

  constructor(o: TerminalOptions = {}) {
    this.stdin = o.stdin ?? process.stdin
    this.stdout = o.stdout ?? process.stdout
    this.mouse = o.mouse ?? true
    this.depth = o.depth ?? detectColorDepth(process.env, this.stdout.isTTY)
  }

  get columns(): number {
    return this.stdout.columns || 80
  }
  get rows(): number {
    return this.stdout.rows || 24
  }
  /** True while the terminal has not consumed earlier output; frames should be dropped. */
  get backpressure(): boolean {
    return this.blocked
  }

  start(): void {
    if (this.active) return
    this.active = true
    this.prev = null
    this.stdin.setRawMode?.(true)
    this.stdin.on('data', this.handleData)
    this.stdin.resume()
    this.stdout.on('resize', this.handleResize)
    process.on('exit', this.restoreSync)
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, this.handleSignal)
    process.on('uncaughtException', this.handleCrash)
    process.on('unhandledRejection', this.handleCrash)
    this.stdout.write(ENTER + (this.mouse ? MOUSE_ON : '') + '\x1b[?2026$p\x1b]11;?\x07')
  }

  stop(): void {
    if (!this.active) return
    this.restoreSync()
    this.stdin.off('data', this.handleData)
    this.stdin.pause()
    this.stdout.off('resize', this.handleResize)
    process.off('exit', this.restoreSync)
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.off(s, this.handleSignal)
    process.off('uncaughtException', this.handleCrash)
    process.off('unhandledRejection', this.handleCrash)
    clearTimeout(this.escTimer)
  }

  setMouse(on: boolean): void {
    this.mouse = on
    if (this.active) this.stdout.write(on ? MOUSE_ON : MOUSE_OFF)
  }

  /** Writes a non-visual sequence such as OSC 52. */
  writeRaw(s: string): void {
    this.stdout.write(s)
  }

  /** Forces the next frame to repaint everything. */
  invalidate(): void {
    this.prev = null
  }

  /** Outputs a frame. Returns false when it was dropped because of backpressure. */
  draw(frame: CellBuffer, cursor: { x: number; y: number } | null): boolean {
    if (!this.active || this.blocked) return false
    const body = diffFrames(this.prev, frame, this.depth)
    const cur = cursor ? `\x1b[${cursor.y + 1};${cursor.x + 1}H\x1b[?25h` : '\x1b[?25l'
    if (body || cur !== this.lastCursor) {
      const hidden = body && cursor ? '\x1b[?25l' : ''
      const out = hidden + body + cur
      this.lastCursor = cur
      const ok = this.stdout.write(this.sync ? `\x1b[?2026h${out}\x1b[?2026l` : out)
      if (!ok) {
        this.blocked = true
        this.stdout.once('drain', () => {
          this.blocked = false
          this.onDrain()
        })
      }
    }
    if (this.prev && this.prev.width === frame.width && this.prev.height === frame.height) this.prev.copyFrom(frame)
    else this.prev = frame.clone()
    return true
  }

  private handleData = (chunk: Buffer): void => {
    clearTimeout(this.escTimer)
    this.dispatch(this.parser.feed(chunk))
    if (this.parser.pending) this.escTimer = setTimeout(() => this.dispatch(this.parser.flush()), 40)
  }

  private dispatch(events: InputEvent[]): void {
    for (const e of events) {
      if (e.type === 'mode') {
        if (e.mode === 2026) this.sync = e.state === 1 || e.state === 2
      } else this.onInput(e)
    }
  }

  private handleResize = (): void => {
    this.prev = null
    this.onResize()
  }

  private restoreSync = (): void => {
    if (!this.active) return
    this.active = false
    try {
      this.stdout.write(RESTORE)
      this.stdin.setRawMode?.(false)
    } catch {
      // The terminal is gone; nothing left to restore.
    }
  }

  private handleSignal = (sig: NodeJS.Signals): void => {
    this.onFatal(sig)
    this.restoreSync()
    process.exit(sig === 'SIGINT' ? 130 : sig === 'SIGTERM' ? 143 : 129)
  }

  private handleCrash = (err: unknown): void => {
    this.onFatal('crash', err)
    this.restoreSync()
    process.stderr.write(`\n${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
    process.exit(1)
  }
}
