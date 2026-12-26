import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { fake, open, p, s, say, setup, sleep } from './harness.ts'
import { terminalRestored } from './pty.ts'

setup()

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
    expect(fake.requests[0]!.body.messages.at(-1).content.split('\n\n<reminder>')[0]).toBe(`你X${'line\n'.repeat(30)}好吗\ntwo`)
  })
  it('switches the permission mode by key and click', async () => {
    await open()
    p.write('\x1b[Z')
    await p.waitFor('Permission mode: accept-edits')
    await sleep(2700)
    const m = p.find('accept-edits')
    p.click(m.x, m.y)
    await p.waitFor(() => p.screen().split('\n').at(-1)!.includes('plan'))
    const plan = p.find('plan')
    p.mouse(2, plan.x, plan.y)
    p.mouse(2, plan.x, plan.y, true)
    p.click(plan.x, plan.y)
    await p.waitFor('! bypass')
    const badge = p.find('! bypass')
    expect(p.term.buffer.active.getLine(badge.y)?.getCell(badge.x)?.getBgColor()).toBe(0xf2788f)
  })
})
