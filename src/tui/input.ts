import { StringDecoder } from 'node:string_decoder'

export interface KeyEvent {
  type: 'key'
  /** Printable text, or a name such as 'enter', 'up', 'escape', 'f1'. */
  name: string
  ctrl: boolean
  alt: boolean
  shift: boolean
  /** Set when the key inserts text. */
  text?: string
}
export interface MouseInput {
  type: 'mouse'
  action: 'down' | 'up' | 'drag' | 'move' | 'wheel'
  button: 'left' | 'middle' | 'right' | 'none'
  /** -1 up, 1 down (wheel only). */
  delta: number
  x: number
  y: number
  shift: boolean
  alt: boolean
  ctrl: boolean
}
export type InputEvent =
  | KeyEvent
  | MouseInput
  | { type: 'paste'; text: string }
  | { type: 'focus'; focused: boolean }
  /** Reply to an OSC 11 query: the terminal's background colour. */
  | { type: 'background'; r: number; g: number; b: number }
  /** Reply to a DECRQM query. */
  | { type: 'mode'; mode: number; state: number }

const LETTER: Record<string, string> = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', P: 'f1', Q: 'f2', R: 'f3', S: 'f4', E: 'begin' }
const TILDE: Record<number, string> = {
  1: 'home', 2: 'insert', 3: 'delete', 4: 'end', 5: 'pageup', 6: 'pagedown', 7: 'home', 8: 'end', 11: 'f1', 12: 'f2', 13: 'f3', 14: 'f4', 15: 'f5',
  17: 'f6', 18: 'f7', 19: 'f8', 20: 'f9', 21: 'f10', 23: 'f11', 24: 'f12',
}
const CODES: Record<number, string> = { 9: 'tab', 13: 'enter', 27: 'escape', 127: 'backspace', 8: 'backspace', 57414: 'enter' }
const PASTE_END = '\x1b[201~'

const key = (name: string, mods = 0, text?: string): KeyEvent => ({
  type: 'key', name, shift: !!(mods & 1), alt: !!(mods & 2), ctrl: !!(mods & 4), ...(text !== undefined ? { text } : {}),
})

/**
 * Incremental terminal input parser. Bytes may arrive split at any point,
 * including inside a UTF-8 character or an escape sequence.
 */
export class InputParser {
  private decoder = new StringDecoder('utf8')
  private buf = ''
  private paste: string | null = null

  /** True when an unfinished escape sequence is waiting for more bytes. */
  get pending(): boolean {
    return this.buf.length > 0 && this.paste === null
  }

  feed(chunk: Uint8Array | string): InputEvent[] {
    this.buf += typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    const out: InputEvent[] = []
    while (this.buf) {
      if (this.paste !== null) {
        const end = this.buf.indexOf(PASTE_END)
        if (end < 0) {
          // Keep a tail that may be the start of the end marker.
          const keep = tailOverlap(this.buf, PASTE_END)
          this.paste += this.buf.slice(0, this.buf.length - keep)
          this.buf = this.buf.slice(this.buf.length - keep)
          break
        }
        out.push({ type: 'paste', text: (this.paste + this.buf.slice(0, end)).replace(/\r\n?/g, '\n') })
        this.paste = null
        this.buf = this.buf.slice(end + PASTE_END.length)
        continue
      }
      const n = this.step(out)
      if (n === 0) break
      this.buf = this.buf.slice(n)
    }
    return out
  }

  /** Called after a short silence: a lone ESC is the Escape key, not a prefix. */
  flush(): InputEvent[] {
    if (!this.pending) return []
    const b = this.buf
    this.buf = ''
    if (b === '\x1b') return [key('escape')]
    if (b.length === 2 && b[0] === '\x1b') return [key(b[1]!, 2)]
    return []
  }

  /** Parses one event from the front of the buffer; returns consumed length, 0 if incomplete. */
  private step(out: InputEvent[]): number {
    const b = this.buf
    if (b[0] !== '\x1b') return this.plain(b, 0, out)
    if (b.length === 1) return 0
    const c = b[1]!
    if (c === '[') return this.csi(b, out)
    if (c === 'O') {
      if (b.length < 3) return 0
      const name = LETTER[b[2]!]
      if (name) out.push(key(name))
      return 3
    }
    if (c === ']' || c === 'P' || c === '_' || c === '^') {
      const m = /\x07|\x1b\\/.exec(b.slice(2))
      const bg = m && /^11;rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)/i.exec(b.slice(2, 2 + m.index))
      if (bg) {
        const [r, g, bl] = [bg[1]!, bg[2]!, bg[3]!].map(v => Math.round((parseInt(v, 16) / (16 ** v.length - 1)) * 255)) as [number, number, number]
        out.push({ type: 'background', r, g, b: bl })
      }
      return m ? 2 + m.index + m[0].length : b.length > 4096 ? b.length : 0
    }
    if (c === '\x1b') {
      out.push(key('escape'))
      return 1
    }
    return 1 + this.plain(b.slice(1), 2, out)
  }

  private plain(b: string, mods: number, out: InputEvent[]): number {
    const cp = b.codePointAt(0)!
    const ch = String.fromCodePoint(cp)
    if (cp === 13) out.push(key('enter', mods))
    else if (cp === 10) out.push(key('j', mods | 4))
    else if (cp === 9) out.push(key('tab', mods))
    else if (cp === 127 || cp === 8) out.push(key('backspace', cp === 8 ? mods | 4 : mods))
    else if (cp === 0) out.push(key('space', mods | 4))
    else if (cp < 27) out.push(key(String.fromCharCode(cp + 96), mods | 4))
    else if (cp < 32) out.push(key(String.fromCharCode(cp + 64).toLowerCase(), mods | 4))
    else if (mods) out.push(key(ch, mods))
    else {
      // Group a run of printable text (fast typing, IME commits) into one event.
      const run = /^[^\x00-\x1f\x7f]+/.exec(b)![0]
      out.push(key(run === ' ' ? 'space' : run, 0, run))
      return run.length
    }
    return ch.length
  }

  private csi(b: string, out: InputEvent[]): number {
    if (b[2] === 'M') {
      // Legacy X10 mouse report: consumed so it cannot leak into the prompt.
      return b.length < 6 ? 0 : 6
    }
    const m = /^\x1b\[([<=>?]?)([0-9;:]*)([ -/]*)([@-~])/.exec(b)
    if (!m) {
      if (/^\x1b\[[<=>?]?[0-9;:]*[ -/]*$/.test(b) && b.length < 64) return 0
      return 2
    }
    const [all, prefix, params, inter, fin] = m as unknown as [string, string, string, string, string]
    const nums = params.split(';').map(p => parseInt(p, 10) || 0)
    if (prefix === '<' && (fin === 'M' || fin === 'm')) out.push(mouse(nums, fin === 'm'))
    else if (prefix === '?' && inter === '$' && fin === 'y') out.push({ type: 'mode', mode: nums[0]!, state: nums[1] ?? 0 })
    else if (prefix) return all.length
    else if (fin === '~') {
      if (nums[0] === 200) this.paste = ''
      else if (nums[0] === 27 && nums.length === 3) out.push(coded(nums[2]!, nums[1]! - 1))
      else if (TILDE[nums[0]!]) out.push(key(TILDE[nums[0]!]!, Math.max(0, (nums[1] ?? 1) - 1)))
    } else if (fin === 'u') {
      const [code, mods] = params.split(';')
      const [mod, ev] = (mods ?? '1').split(':')
      if (ev !== '3') out.push(coded(parseInt(code!, 10), Math.max(0, (parseInt(mod!, 10) || 1) - 1)))
    } else if (fin === 'I' || fin === 'O') out.push({ type: 'focus', focused: fin === 'I' })
    else if (fin === 'Z') out.push(key('tab', 1))
    else if (LETTER[fin]) out.push(key(LETTER[fin], Math.max(0, (nums[1] ?? 1) - 1)))
    return all.length
  }
}

function coded(code: number, mods: number): KeyEvent {
  mods &= 7
  if (CODES[code]) return key(CODES[code], mods)
  const ch = String.fromCodePoint(code)
  if (ch === ' ') return key('space', mods, mods & 6 ? undefined : ' ')
  return key(ch, mods, mods & 6 ? undefined : mods & 1 ? ch.toUpperCase() : ch)
}

function mouse([cb = 0, x = 1, y = 1]: number[], up: boolean): MouseInput {
  const base = { type: 'mouse', x: x - 1, y: y - 1, shift: !!(cb & 4), alt: !!(cb & 8), ctrl: !!(cb & 16) } as const
  if (cb & 64) return { ...base, action: 'wheel', button: 'none', delta: (cb & 3) === 0 ? -1 : (cb & 3) === 1 ? 1 : 0 }
  const button = (['left', 'middle', 'right', 'none'] as const)[cb & 3]!
  if (cb & 32) return { ...base, action: button === 'none' ? 'move' : 'drag', button, delta: 0 }
  return { ...base, action: up ? 'up' : 'down', button, delta: 0 }
}

function tailOverlap(s: string, marker: string): number {
  for (let n = Math.min(marker.length - 1, s.length); n > 0; n--) if (s.endsWith(marker.slice(0, n))) return n
  return 0
}
