import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { fake, open, p, s, say, setup, sleep } from './harness.ts'

setup()

describe('supercode in the interface', () => {
  it('shows the plan, runs it, lets the user watch, pause and stop agents', async () => {
    rmSync(path.join(s.repo, '.git'), { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: s.repo })
    writeFileSync(path.join(s.repo, 'a.txt'), 'old\n')
    const task = (id: string, files: string[]) => ({ id, kind: 'change', title: `Task ${id}`, goal: 'x', files, acceptance: ['fine'] })
    let release = () => {}
    const held = new Promise<void>(r => (release = r))
    fake.script = async ({ body }) => {
      const ms = body.messages as any[]
      const first = String(ms[1].content)
      const step = ms.filter(m => m.role === 'assistant').length
      if (first.startsWith('# Role: reviewer')) return step ? { text: 'ok' } : { calls: [{ name: 'verdict', input: { ok: true } }] }
      if (first.startsWith('# Role: worker')) {
        const slow = first.includes('Task slow')
        if (step === 0) return { calls: [{ name: 'read', input: { path: 'a.txt' } }] }
        if (slow) await held
        return step === 1 ? { calls: [{ name: 'write', input: { path: slow ? 'slow.txt' : 'a.txt', content: 'new\n' } }] } : { text: 'did it' }
      }
      return step ? { text: 'All finished.' } : { calls: [{ name: 'orchestrate', input: { goal: 'Two things', tasks: [task('quick', ['a.txt']), task('slow', ['slow.txt'])] } }] }
    }
    await open(['--permission-mode', 'accept-edits'], { rows: 40 })
    await say('supercode do both')
    await p.waitFor('Run this plan with several agents')
    expect(p.screen()).toMatch(/quick · change: Task quick[\s\S]*At least 4 sub-agents/)
    await sleep(850)
    p.write('1')
    await p.waitFor('Tasks 1/2')
    expect(readFileSync(path.join(s.repo, 'a.txt'), 'utf8')).toBe('new\n')
    p.write('/tasks\r')
    await p.waitFor(/Work 1\/2/)
    expect(p.screen()).toMatch(/● Task slow[\s\S]*Review 1\/1/)
    expect(p.screen()).toContain('✓ Task quick')
    if (!/▸ \d\. ● Task slow/.test(p.screen())) p.write('\x1b[B')
    await p.waitFor(/▸ \d\. ● Task slow/)
    p.write('p')
    await p.waitFor('‖ Task slow')
    // Clicking opens the details, where it can be resumed.
    const row = p.find('‖ Task slow')
    p.click(row.x + 2, row.y)
    await p.waitFor('1. Resume')
    p.write('1')
    await p.waitFor('● Task slow')
    p.write('x')
    await p.waitFor('■ Task slow')
    release()
    p.write('\x1b')
    await p.waitFor('All finished.')
    expect(p.screen()).toMatch(/1\/2 tasks done · 1 files changed/)
  })
})
