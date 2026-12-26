import { spawn } from '@lydell/node-pty'
import xterm from '@xterm/headless'
import unicode11 from '@xterm/addon-unicode11'

export interface Pty {
  raw(): string
  screen(): string
  write(s: string): void
  click(x: number, y: number): void
  mouse(cb: number, x: number, y: number, up?: boolean): void
  resize(cols: number, rows: number): void
  waitFor(what: string | RegExp | (() => boolean), ms?: number): Promise<void>
  /** Position of text on screen (0-based). */
  find(text: string): { x: number; y: number }
  kill(sig?: string): void
  exit: Promise<{ exitCode: number; signal?: number | undefined }>
  term: InstanceType<typeof xterm.Terminal>
}

export function startPty(args: string[], o: { cwd?: string; env?: Record<string, string | undefined>; cols?: number; rows?: number } = {}): Pty {
  const cols = o.cols ?? 100
  const rows = o.rows ?? 30
  const term = new xterm.Terminal({ cols, rows, allowProposedApi: true, scrollback: 1000 })
  term.loadAddon(new unicode11.Unicode11Addon() as never)
  term.unicode.activeVersion = '11'
  let raw = ''
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries({ ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', NO_COLOR: undefined, FORCE_COLOR: undefined, ...o.env })) if (v !== undefined) env[k] = v
  const p = spawn(process.execPath, args, { cols, rows, cwd: o.cwd ?? process.cwd(), env, name: 'xterm-256color' })
  p.onData(d => {
    raw += d
    term.write(d)
  })
  term.onData(d => p.write(d))
  const exit = new Promise<{ exitCode: number; signal?: number | undefined }>(r => p.onExit(r))
  const screen = () => {
    const b = term.buffer.active
    return Array.from({ length: term.rows }, (_, y) => b.getLine(b.viewportY + y)?.translateToString(true).trimEnd() ?? '').join('\n')
  }
  const api: Pty = {
    raw: () => raw,
    screen,
    term,
    exit,
    write: s => p.write(s),
    mouse: (cb, x, y, up = false) => p.write(`\x1b[<${cb};${x + 1};${y + 1}${up ? 'm' : 'M'}`),
    click(x, y) {
      api.mouse(0, x, y)
      api.mouse(0, x, y, true)
    },
    resize(c, r) {
      term.resize(c, r)
      p.resize(c, r)
    },
    find(text) {
      const b = term.buffer.active
      for (let y = 0; y < term.rows; y++) {
        const line = b.getLine(b.viewportY + y)
        if (!line) continue
        let s = ''
        const cols: number[] = []
        for (let x = 0; x < term.cols; x++) {
          const c = line.getCell(x)!
          if (c.getWidth() === 0) continue
          for (const _ of c.getChars() || ' ') cols.push(x)
          s += c.getChars() || ' '
        }
        const i = [...s].join('\u0000').indexOf([...text].join('\u0000'))
        if (i >= 0) return { x: cols[[...s].join('\u0000').slice(0, i).split('\u0000').length - 1]!, y }
      }
      throw new Error(`"${text}" is not on screen:\n${screen()}`)
    },
    async waitFor(what, ms = 15_000) {
      const ok = () => (typeof what === 'function' ? what() : typeof what === 'string' ? screen().includes(what) : what.test(screen()))
      const end = Date.now() + ms
      while (!ok()) {
        if (Date.now() > end) throw new Error(`Timed out waiting for ${String(what)}. Screen:\n${screen()}\n--- raw tail ---\n${JSON.stringify(raw.slice(-600))}`)
        await new Promise(r => setTimeout(r, 25))
      }
    },
    kill: s => p.kill(process.platform === 'win32' ? undefined : s),
  }
  return api
}

/** Asserts that every mode the program switched on was switched off again. */
export function terminalRestored(raw: string): string[] {
  const problems: string[] = []
  const last = (on: string, off: string, name: string) => {
    if (raw.lastIndexOf(off) < raw.lastIndexOf(on)) problems.push(`${name} left on`)
  }
  // Windows' own pseudo console asks for 1004 itself, so there it says nothing about the program.
  for (const m of [1000, 1002, 1003, 1006, ...(process.platform === 'win32' ? [] : [1004]), 2004, 1049, 2026]) last(`\x1b[?${m}h`, `\x1b[?${m}l`, `mode ${m}`)
  last('\x1b[?25l', '\x1b[?25h', 'cursor')
  last('\x1b[>1u', '\x1b[<u', 'kitty keyboard')
  return problems
}
