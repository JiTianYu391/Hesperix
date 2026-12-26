import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BIN, type Sandbox, sandbox } from '../helpers/cli.ts'
import { type FakeProvider, startFake } from '../helpers/fake-provider.ts'
import { type Pty, startPty, terminalRestored } from './pty.ts'

const LEVELS = [{ id: 'fake-large', context_length: 200_000, effort: { supported_levels: ['low', 'medium', 'high', 'max'], default_level: 'medium' } }, { id: 'fake-mini', context_length: 8000 }, { id: 'embed-1-embedding' }]
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
let fake: FakeProvider
let s: Sandbox
let p: Pty
const open = async (args: string[] = [], o: { env?: Record<string, string | undefined>; cols?: number; rows?: number } = {}) => {
  p = startPty([BIN, ...args], { cwd: s.repo, env: { ...s.env, SSH_TTY: '/dev/pts/9', ...o.env }, cols: o.cols ?? 100, rows: o.rows ?? 34 })
  await p.waitFor('Fake Large')
}
beforeEach(async () => {
  fake = await startFake([], LEVELS)
  s = sandbox(fake.url)
})
afterEach(async () => {
  p?.kill('SIGKILL')
  await fake.close()
})
const say = async (t: string) => {
  p.write(t)
  await p.waitFor(t.slice(0, 20))
  p.write('\r')
}

describe('conversation', () => {
  it('streams a turn, asks before editing, and accepts clicks', async () => {
    writeFileSync(path.join(s.repo, 'a.ts'), 'let a = 1\n')
    fake.script = [
      { thinking: 'First I look. Then I act.', calls: [{ name: 'read', input: { path: 'a.ts' } }] },
      { calls: [{ name: 'edit', input: { path: 'a.ts', old: '1', new: '2' } }] },
      { text: '**All** done.' },
    ]
    await open()
    await say('change it')
    await p.waitFor('Allow once')
    expect(p.screen()).toMatch(/1 - let a = 1[\s\S]*1 \+ let a = 2/)
    expect(readFileSync(path.join(s.repo, 'a.ts'), 'utf8')).toBe('let a = 1\n')
    const b = p.find('1. Allow once')
    p.click(b.x + 5, b.y)
    await p.waitFor('All done.')
    await p.waitFor('Took')
    expect(readFileSync(path.join(s.repo, 'a.ts'), 'utf8')).toBe('let a = 2\n')
    expect(p.screen()).toMatch(/● Read\(a\.ts\)\n\s+⎿ {2}Read 1 lines ▸/)
    // Clicking a folded block opens it, clicking again folds it.
    const t = p.find('Read 1 lines')
    p.click(t.x, t.y)
    await p.waitFor('Read 1 lines ▾')
    const th = p.find('∴ Thought')
    p.click(th.x, th.y)
    await p.waitFor('First I look')
    // Two quick clicks would be a double click, which selects a word.
    await sleep(600)
    p.click(th.x, th.y)
    await p.waitFor(() => !p.screen().includes('First I look'))
  })
  it('declines with a reason typed by the user', async () => {
    fake.script = [{ calls: [{ name: 'bash', input: { command: 'touch no' } }] }, { text: 'Understood.' }]
    await open()
    await say('go')
    await p.waitFor('touch no')
    await sleep(850)
    p.write('3')
    await p.waitFor('Reason')
    p.write('use make instead\r')
    await p.waitFor('Understood.')
    expect(JSON.stringify(fake.requests[1]!.body.messages.at(-1))).toContain('use make instead')
    expect(existsSync(path.join(s.repo, 'no'))).toBe(false)
  })
  it('does not take typed letters for an answer', async () => {
    fake.script = [{ calls: [{ name: 'bash', input: { command: 'touch no' } }], delayMs: 60 }, { text: 'x' }]
    await open()
    await say('go')
    for (let i = 0; i < 30 && !p.screen().includes('Allow once'); i++) {
      p.write('y1')
      await sleep(40)
    }
    p.write('y1y')
    await sleep(200)
    expect(p.screen()).toContain('Allow once')
    expect(existsSync(path.join(s.repo, 'no'))).toBe(false)
  })
  it('Esc interrupts; the session goes on and can be resumed', async () => {
    fake.script = [{ text: 'word '.repeat(200), delayMs: 30 }, { text: 'second answer' }]
    await open()
    await say('first question')
    await p.waitFor('word word')
    p.write('\x1b')
    await p.waitFor('Interrupted')
    await say('next question')
    await p.waitFor('second answer')
    p.write('\x03')
    await sleep(50)
    p.write('\x03')
    expect((await p.exit).exitCode).toBe(0)
    expect(terminalRestored(p.raw())).toEqual([])
    expect(p.raw()).toMatch(/--resume [\da-f]{8}/)
    await open(['--continue'])
    await p.waitFor('second answer')
    expect(p.screen()).toContain('first question')
  })
  it('sends messages typed while working', async () => {
    fake.script = [{ calls: [{ name: 'read', input: { path: '.' } }], delayMs: 150 }, { text: 'ok both' }]
    await open()
    await say('first')
    await p.waitFor('…')
    p.write('and also this\r')
    await p.waitFor('⋯ and also this')
    await p.waitFor('ok both')
    expect(fake.requests[1]!.body.messages.at(-1).content).toBe('and also this')
    expect(p.screen()).toContain('❯ and also this')
  })
  it('explains a rejected key', async () => {
    fake.script = [{ status: 401 }]
    await open()
    await say('hi')
    await p.waitFor('Invalid key')
  })
})

describe('input', () => {
  it('completes commands and files with keys and mouse', async () => {
    writeFileSync(path.join(s.repo, 'readme-first.md'), 'hello file')
    await open()
    p.write('/mo')
    await p.waitFor('/model')
    p.write('\r')
    await p.waitFor('Fake Mini')
    expect(p.screen()).not.toContain('Embed')
    expect(p.screen()).toMatch(/Fake Mini.* 8\.0k/)
    p.write('mini\r')
    await p.waitFor(() => /Fake Mini/.test(p.screen().split('\n').at(-1)!))
    p.write('look at @rea')
    await p.waitFor('▸ readme-first.md')
    const f = p.find('readme-first.md')
    p.click(f.x + 2, f.y)
    await p.waitFor('❯ look at @readme-first.md')
    p.write('\r')
    await p.waitFor('done')
    expect(JSON.stringify(fake.requests[0]!.body.messages.at(-1))).toContain('hello file')
    expect(fake.requests[0]!.body.model).toBe('fake-mini')
  })
  it('handles several lines, paste, wide text and clicking to place the cursor', async () => {
    await open()
    p.write('你好吗\x1b\rtwo')
    await p.waitFor('two')
    const c = p.find('你好吗')
    p.click(c.x + 2, c.y)
    await sleep(100)
    p.write('X')
    await p.waitFor('你X好吗')
    p.write(`\x1b[200~${'line\n'.repeat(30)}\x1b[201~`)
    await p.waitFor('[Pasted #1 · 31 lines]')
    p.write('\r')
    await p.waitFor('done')
    expect(fake.requests[0]!.body.messages.at(-1).content).toBe(`你X${'line\n'.repeat(30)}好吗\ntwo`)
  })
  it('switches the permission mode by key and click', async () => {
    await open()
    p.write('\x1b[Z')
    await p.waitFor('Permission mode: accept-edits')
    await sleep(2700)
    const m = p.find('accept-edits')
    p.click(m.x, m.y)
    await p.waitFor(() => p.screen().split('\n').at(-1)!.includes('plan'))
  })
})

describe('scrolling and selection', () => {
  it('pauses following, offers the way back, selects and copies', async () => {
    fake.script = [{ text: Array.from({ length: 80 }, (_, i) => `row number ${i}`).join('\n\n') }, { text: 'fresh news' }]
    await open()
    await say('long')
    await p.waitFor('row number 79')
    for (let i = 0; i < 5; i++) p.mouse(64, 20, 5)
    await p.waitFor('Back to bottom')
    expect(p.screen()).not.toContain('row number 79')
    const r = p.find('row number 6')
    p.mouse(0, r.x, r.y)
    p.mouse(32, r.x + 5, r.y)
    p.mouse(32, r.x + 9, r.y)
    p.mouse(0, r.x + 9, r.y, true)
    await p.waitFor(/Copied 10 characters \(OSC 52\)/)
    expect(p.raw()).toContain(`\x1b]52;c;${Buffer.from('row number').toString('base64')}\x07`)
    // Double click takes a word, triple click the line.
    p.click(r.x + 1, r.y)
    p.click(r.x + 1, r.y)
    await p.waitFor('Copied 3 characters')
    p.click(r.x + 1, r.y)
    await p.waitFor(/Copied 1[23] characters/)
    p.write('more\r')
    await p.waitFor('fresh news')
    for (let i = 0; i < 3; i++) p.mouse(64, 20, 5)
    await p.waitFor('Back to bottom')
    const b = p.find('Back to bottom')
    p.click(b.x, b.y)
    await p.waitFor(() => !p.screen().includes('Back to bottom'))
    // The scrollbar can be dragged.
    p.mouse(0, 99, 10)
    p.mouse(32, 99, 0)
    p.mouse(0, 99, 0, true)
    await p.waitFor('Hesperix')
  })
})

describe('effort slider', () => {
  const lastRow = () => p.screen().split('\n').at(-1)!
  it('reaches supercode with keys; another level switches it off; Esc restores', async () => {
    await open()
    p.write('/effort\r')
    await p.waitFor('Thinking effort')
    expect(p.screen()).toMatch(/low +medium +high +max +┊ +supercode/)
    p.write('\x1b[C\x1b[C\x1b[C')
    await p.waitFor('high + multi-agent')
    // Typing and clicking still work while the ripple runs.
    p.write('\x1b[D\x1b[C\r')
    await p.waitFor(() => lastRow().includes('≋ supercode · high'))
    await say('do it')
    await p.waitFor('done')
    expect(fake.requests[0]!.body.reasoning_effort).toBe('high')
    p.write('/effort\r')
    await p.waitFor('Thinking effort')
    p.write('\x1b[H')
    await sleep(100)
    p.write('\x1b')
    await p.waitFor(() => !p.screen().includes('Thinking effort'))
    expect(lastRow()).toContain('≋ supercode')
    p.write('/effort\r')
    await p.waitFor('Thinking effort')
    p.write('\x1b[H\r')
    await p.waitFor(() => /low/.test(lastRow()) && !lastRow().includes('supercode'))
    await say('again')
    await p.waitFor(() => fake.requests.length === 2)
    expect(fake.requests[1]!.body.reasoning_effort).toBe('low')
    expect(JSON.stringify(fake.requests.map(r => ({ ...r.body, messages: 0, tools: 0 })))).not.toContain('supercode')
  })
  it('works by click and by drag, and from the status bar', async () => {
    await open()
    const e = p.find('medium')
    p.click(e.x + 1, e.y)
    await p.waitFor('Thinking effort')
    const sc = p.find('supercode')
    p.click(sc.x + 4, sc.y - 1)
    await sleep(200)
    p.write('\r')
    await p.waitFor(() => lastRow().includes('≋ supercode'))
    await sleep(1200)
    const st = p.find('≋ supercode ·')
    p.click(st.x + 3, st.y)
    await p.waitFor('Thinking effort')
    const hi = p.find('high')
    const sc2 = p.find('supercode')
    p.mouse(0, sc2.x + 4, sc2.y - 1)
    p.mouse(32, 60, sc2.y - 1)
    p.mouse(32, hi.x + 1, hi.y - 1)
    p.mouse(0, hi.x + 1, hi.y - 1, true)
    await sleep(200)
    p.write('\r')
    await p.waitFor(() => /high/.test(lastRow()) && !lastRow().includes('supercode'))
  })
  it('the command and the keyword', async () => {
    await open()
    p.write('/supercode on\r')
    await p.waitFor(() => lastRow().includes('≋ supercode'))
    p.write('/supercode off\r')
    await p.waitFor(() => /medium/.test(lastRow()))
    await say('supercode please')
    await p.waitFor('done')
    expect(fake.requests[0]!.body.reasoning_effort).toBe('high')
    await say('normal again')
    await p.waitFor(() => fake.requests.length === 2)
    expect(fake.requests[1]!.body).not.toHaveProperty('reasoning_effort')
    expect(lastRow()).not.toContain('≋')
  })
})

describe('robustness', () => {
  it('is idle when nothing happens', async () => {
    await open()
    p.write('/supercode on\r')
    await sleep(3500)
    const n = p.raw().length
    await sleep(800)
    expect(p.raw().length).toBe(n)
  })
  it('survives narrow and changing sizes', async () => {
    fake.script = [{ text: '| a | b |\n|-|-|\n| long cell content here | x |\n', delayMs: 40 }]
    await open()
    await say('go')
    for (const [c, r] of [[40, 12], [22, 8], [120, 40], [60, 20]] as const) {
      p.resize(c, r)
      await sleep(120)
    }
    await p.waitFor('Took')
    expect(Math.max(...p.screen().split('\n').map(l => [...l].length))).toBeLessThanOrEqual(60)
  })
  it.each([['SIGTERM', 143], ['SIGINT', 130]] as const)('restores the terminal after %s', async (sig, code) => {
    fake.script = [{ text: 'x '.repeat(500), delayMs: 20 }]
    await open()
    await say('go')
    await p.waitFor('x x x')
    p.kill(sig)
    expect((await p.exit).exitCode).toBe(code)
    expect(terminalRestored(p.raw())).toEqual([])
  })
  it('--no-mouse never asks for mouse events; --no-animation and NO_COLOR work', async () => {
    await open(['--no-mouse', '--no-animation'], { env: { NO_COLOR: '1' } })
    expect(p.raw()).not.toContain('\x1b[?1000h')
    p.write('/supercode on\r')
    await p.waitFor('≋ supercode')
    expect(p.raw()).not.toMatch(/\x1b\[[\d;]*38;/)
    expect(p.raw()).not.toMatch(/[░▒▓]/)
  })
})

describe('first run', () => {
  it('goes from nothing to a conversation: vendor, key, model', async () => {
    s = sandbox()
    fake.modelsStatus = 401
    p = startPty([BIN], { cwd: s.repo, env: s.env, cols: 100, rows: 34 })
    await p.waitFor('Choose a vendor')
    p.write('custom')
    await sleep(100)
    p.write('\r')
    await p.waitFor('Name')
    p.write('Box\r')
    await p.waitFor('Base URL')
    p.write(`${fake.url}/v1\r`)
    await p.waitFor('Protocol')
    p.write('\r')
    await p.waitFor('Extra headers')
    p.write('\r')
    await p.waitFor('API key')
    p.write('\x1b[200~sk-super-secret-1\x1b[201~')
    await p.waitFor('••••')
    expect(p.screen()).not.toContain('sk-super')
    p.write('\r')
    await p.waitFor('✗ Invalid key')
    fake.modelsStatus = 200
    p.write('2')
    await p.waitFor('Fake Large')
    p.write('\r')
    await p.waitFor('Type a task')
    await p.waitFor(() => p.screen().split('\n').at(-1)!.length > 5)
    await sleep(200)
    p.write('hi')
    await sleep(100)
    p.write('\r')
    await p.waitFor('done')
    expect(p.raw()).not.toContain('sk-super-secret-1')
    expect(fake.requests[0]!.headers.authorization).toBe('Bearer sk-super-secret-1')
  })
  it('finds keys in the environment', async () => {
    s = sandbox()
    p = startPty([BIN], { cwd: s.repo, env: { ...s.env, DEEPSEEK_API_KEY: 'k', HTTPS_PROXY: 'http://127.0.0.1:1' }, cols: 100, rows: 34 })
    await p.waitFor('Found in the environment: DeepSeek')
    await p.waitFor('Enter a model ID')
  })
})
