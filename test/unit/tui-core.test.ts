import { describe, expect, it } from 'vitest'
import { ripple, RIPPLE_MS, rippleRadius, rippleDistance, shimmer } from '../../src/tui/animation.ts'
import { logo } from '../../src/tui/app/logo.ts'
import { Attr, CellBuffer } from '../../src/tui/buffer.ts'
import { contrast, detectColorDepth, hex, sgrColor, shownAs, to16, to256 } from '../../src/tui/color.ts'
import { diffFrames } from '../../src/tui/diff.ts'
import { type InputEvent, InputParser } from '../../src/tui/input.ts'
import { lineText, lineWidth, truncateLine, wrapLine } from '../../src/tui/spans.ts'
import { DARK, LIGHT } from '../../src/tui/theme.ts'
import { sanitize, stringWidth, truncate } from '../../src/tui/width.ts'
import xterm from '@xterm/headless'

describe('width', () => {
  it('measures CJK, full-width, emoji and combining text', () => {
    expect(stringWidth('abc')).toBe(3)
    expect(stringWidth('昏星')).toBe(4)
    expect(stringWidth('ＡＢ')).toBe(4)
    expect(stringWidth('👩‍👩‍👧')).toBe(2)
    expect(stringWidth('🇨🇳')).toBe(2)
    expect(stringWidth('e\u0301')).toBe(1)
    expect(stringWidth('✻≋⎿●')).toBe(4)
  })
  it('never cuts a wide character in half', () => {
    expect(truncate('昏星昏星', 5)).toBe('昏星…')
    expect(truncate('昏星昏星', 4)).toBe('昏…')
    expect(lineWidth(truncateLine([{ text: '昏星昏星' }], 6))).toBeLessThanOrEqual(6)
  })
  it('removes control sequences from untrusted text', () => {
    expect(sanitize('a\x1b[31mb\x1b]0;evil\x07c\x1b[2Jd\u202ee')).toBe('abcde')
    expect(sanitize('x\x1b]52;c;aGk=\x1b\\y')).toBe('xy')
  })
})

describe('wrapping', () => {
  it('breaks Latin at spaces and CJK between characters', () => {
    expect(wrapLine([{ text: 'hello brave world' }], 11).map(lineText)).toEqual(['hello brave', 'world'])
    expect(wrapLine([{ text: '夕阳沉入地平线。' }], 14).map(lineText)).toEqual(['夕阳沉入地平', '线。'])
    for (const l of wrapLine([{ text: '混合 mixed 文本 with 很多 words 在一起' }], 9)) expect(lineWidth(l)).toBeLessThanOrEqual(9)
  })
  it('splits words longer than the line and keeps every character', () => {
    expect(wrapLine([{ text: 'a'.repeat(25) }], 10).map(lineText)).toEqual(['a'.repeat(10), 'a'.repeat(10), 'a'.repeat(5)])
  })
})

describe('cell buffer', () => {
  it('blanks the other half when a wide character is overwritten', () => {
    const b = new CellBuffer(6, 1)
    b.text(0, 0, '昏星')
    b.text(1, 0, 'x')
    expect(b.rowText(0)).toBe(' x星  ')
    b.text(2, 0, 'y')
    expect(b.rowText(0)).toBe(' xy   ')
  })
  it('replaces a wide character at the clip edge with a space', () => {
    const b = new CellBuffer(5, 1)
    b.text(0, 0, 'abc昏星', {}, { x: 0, y: 0, w: 4, h: 1 })
    expect(b.rowText(0)).toBe('abc  ')
  })
})

/** Applies diffs to a real terminal emulator and compares the result with a full paint. */
async function replay(frames: CellBuffer[]): Promise<string> {
  const { width, height } = frames[0]!
  const t = new xterm.Terminal({ cols: width, rows: height, allowProposedApi: true })
  let prev: CellBuffer | null = null
  for (const f of frames) {
    await new Promise<void>(r => t.write(diffFrames(prev, f, 'truecolor'), r))
    prev = f.clone()
  }
  return Array.from({ length: height }, (_, y) => t.buffer.active.getLine(y)!.translateToString().trimEnd()).join('\n')
}

describe('diff', () => {
  it('writes nothing for identical frames and little for small changes', () => {
    const a = new CellBuffer(80, 24)
    a.text(3, 4, '夕阳 hello')
    const b = a.clone()
    expect(diffFrames(a, b, 'truecolor')).toBe('')
    b.text(3, 4, '夕陽')
    expect(diffFrames(a, b, 'truecolor')).toBe('\x1b[5;6H\x1b[0m陽\x1b[0m')
  })
  it('matches a full paint for random wide-character edits', async () => {
    let seed = 7
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n
    const words = ['昏', '星a', 'xy', 'ＡＢ', ' ', '한글', 'z', '地平线']
    const frames = [new CellBuffer(24, 6)]
    for (let i = 0; i < 120; i++) {
      const f = frames.at(-1)!.clone()
      f.text(rnd(24), rnd(6), words[rnd(words.length)]!, { fg: rnd(2) ? hex('#ff0000') : 0 })
      frames.push(f)
    }
    expect(await replay(frames)).toBe(frames.at(-1)!.toString())
  })
})

describe('colour fallback', () => {
  it('maps truecolor to 256 and 16 colours', () => {
    expect(to256(hex('#ff0000'))).toBe(196)
    expect(to16(hex('#ffffff'))).toBe(15)
    expect(sgrColor(hex('#010203'), true, 'truecolor')).toBe('48;2;1;2;3')
    expect(sgrColor(hex('#010203'), true, 'none')).toBe('')
  })
  it('honours NO_COLOR and terminal hints', () => {
    expect(detectColorDepth({ NO_COLOR: '1', COLORTERM: 'truecolor' })).toBe('none')
    expect(detectColorDepth({ COLORTERM: 'truecolor' })).toBe('truecolor')
    expect(detectColorDepth({ TERM: 'xterm-256color' })).toBe(process.platform === 'win32' ? 'truecolor' : '256')
    if (process.platform !== 'win32') expect(detectColorDepth({ TERM: 'linux' })).toBe('16')
  })
})

const feed = (...chunks: (string | Buffer)[]): InputEvent[] => {
  const p = new InputParser()
  return chunks.flatMap(c => p.feed(c))
}

describe('input parser', () => {
  const stream = '\x1b[<0;10;5M\x1b[<32;12;5M\x1b[<0;12;5m\x1b[<65;1;1M\x1b[<35;300;200M中文a\x1b[A\x1b[1;5C\x1b[200~粘贴\r\nx\x1b[31m\x1b[201~\x1b[13;2u\x03'
  it('parses SGR mouse, keys and paste', () => {
    const e = feed(stream)
    expect(e.map(x => (x.type === 'mouse' ? `${x.action}@${x.x},${x.y}` : x.type === 'key' ? `${x.ctrl ? 'C-' : ''}${x.shift ? 'S-' : ''}${x.name}` : x.type))).toEqual([
      'down@9,4', 'drag@11,4', 'up@11,4', 'wheel@0,0', 'move@299,199', '中文a', 'up', 'C-right', 'paste', 'S-enter', 'C-c',
    ])
    expect(e[8]).toEqual({ type: 'paste', text: '粘贴\nx\x1b[31m' })
  })
  it('gives the same events however the bytes are split', () => {
    const bytes = Buffer.from(stream)
    const norm = (e: InputEvent[]) => {
      const out: unknown[] = []
      for (const x of e) {
        const last = out.at(-1) as { type: string; text?: string; name: string } | undefined
        if (x.type === 'key' && x.text && last?.type === 'key' && last.text) Object.assign(last, { text: last.text + x.text, name: last.text + x.text })
        else out.push({ ...x })
      }
      return out
    }
    const whole = norm(feed(bytes))
    for (let i = 1; i < bytes.length; i++) expect(norm(feed(bytes.subarray(0, i), bytes.subarray(i)))).toEqual(whole)
    expect(norm(feed(...Array.from(bytes, b => Buffer.from([b]))))).toEqual(whole)
  })
  it('tells a lone Escape from the start of a sequence', () => {
    const p = new InputParser()
    expect(p.feed('\x1b')).toEqual([])
    expect(p.pending).toBe(true)
    expect(p.flush()).toMatchObject([{ name: 'escape' }])
    expect(p.feed('\x1bw')).toMatchObject([{ name: 'w', alt: true }])
  })
  it('reads terminal replies without leaking them as text', () => {
    expect(feed('\x1b[?2026;2$y\x1b]11;rgb:1616/1313/1f1f\x07')).toEqual([{ type: 'mode', mode: 2026, state: 2 }, { type: 'background', r: 22, g: 19, b: 31 }])
  })
})

describe('ripple', () => {
  const base = () => {
    const b = new CellBuffer(48, 12)
    b.text(2, 3, '夕阳 sunset text stays readable')
    b.text(2, 9, '> prompt 输入')
    return b
  }
  const origin = { x: 30, y: 6 }
  const picture = (b: CellBuffer) =>
    Array.from({ length: b.height }, (_, y) => Array.from({ length: b.width }, (_, x) => {
      const i = y * b.width + x
      return b.bg[i] === 0 ? '.' : ((b.bg[i]! >> 16) & 255) > 120 ? '#' : '+'
    }).join('')).join('\n')
  it.each([0, 150, 300, 600, 890])('key frame at %i ms', ms => {
    expect(picture(ripple(base(), ms, origin, DARK))).toMatchSnapshot()
  })
  it('keeps text, moves outwards and ends on the original frame', () => {
    const radii = [0, 200, 400, 800].map(t => rippleRadius(t, 48, 12, origin))
    expect([...radii].sort((a, b) => a - b)).toEqual(radii)
    for (const theme of [DARK, LIGHT])
      for (let t = 0; t < RIPPLE_MS; t += 45) {
        const b = ripple(base(), t, origin, theme)
        expect(b.rowText(3)).toContain('夕阳')
        expect(b.rowText(3).replace(/[░▒▓]/g, ' ')).toContain('夕阳 sunset text stays readable')
      }
    expect(picture(ripple(base(), RIPPLE_MS, origin, DARK))).toBe(picture(base()))
  })
  it.each(['truecolor', '256'] as const)('keeps every text cell at 4.5:1 while it passes, then restores it (%s)', depth => {
    for (const theme of [DARK, LIGHT]) {
      const frame = () => {
        const b = new CellBuffer(60, 14)
        ;[theme.faint, theme.muted, theme.border, theme.text, theme.supercode.base, theme.syntax.comment, 0].forEach((fg, i) => b.text(1, i * 2, '暗灰文字 faint text 0123 ⎿ ❯', { fg, ...(i % 2 ? { bg: theme.diffDelBg } : {}), attrs: Attr.dim }))
        return b
      }
      const plain = frame()
      let touched = 0
      for (let t = 0; t < RIPPLE_MS; t += 15) {
        const b = ripple(frame(), t, origin, theme, depth)
        for (let i = 0; i < b.ch.length; i++) {
          if (b.bg[i] === plain.bg[i] || b.ch[i] === 32 || b.wide[i] === 0 || plain.ch[i] === 32) continue
          touched++
          expect(contrast(shownAs(b.fg[i]!, depth), shownAs(b.bg[i]!, depth))).toBeGreaterThanOrEqual(4.5)
        }
      }
      expect(touched).toBeGreaterThan(1000)
      expect(ripple(frame(), RIPPLE_MS, origin, theme, depth).fg).toEqual(plain.fg)
    }
  })
  it('treats a cell as twice as tall as wide', () => {
    expect(rippleDistance(origin.x + 10, origin.y, origin)).toBe(rippleDistance(origin.x, origin.y + 5, origin))
  })
  it('stays cheap on a large terminal', () => {
    const b = new CellBuffer(240, 70)
    const t = performance.now()
    for (let i = 0; i < 30; i++) ripple(b, i * 30, { x: 120, y: 35 }, DARK)
    expect((performance.now() - t) / 30).toBeLessThan(20)
  })
  it('shimmer never changes the text', () => {
    for (let t = 0; t < 2000; t += 33) expect(lineText(shimmer('正在航行…', t, 1, 2, 1500))).toBe('正在航行…')
  })
})

it('draws the moth in one contrasting color and keeps the header inside the terminal', () => {
  const header = logo({ version: 'dev', cwd: '/项目/'.repeat(40) })
  for (const t of [DARK, LIGHT]) {
    const lines = header(80, t)
    expect(lines).toHaveLength(6)
    expect(lines.map(l => l[0]!.style?.fg)).toEqual(Array(6).fill(t.accent))
    expect(contrast(t.accent, t.background)).toBeGreaterThan(4.5)
    for (const l of lines) {
      const art = l[0]!.text.slice(1, -3)
      expect(art).toHaveLength(20)
      expect(art).toBe([...art].reverse().join(''))
    }
    for (const width of [24, 43, 44, 80]) {
      const rows = header(width, t)
      expect(rows.map(lineText).join('')).toContain('Hesperix')
      expect(rows.every(l => lineWidth(l) <= width)).toBe(true)
    }
  }
})
