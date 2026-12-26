import { existsSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { sandbox } from '../helpers/cli.ts'
import { ecoRepo } from '../helpers/eco-repo.ts'
import { fake, launch, p, s, say, setup, sleep, use } from './harness.ts'

setup()

describe('projects with their own configuration', () => {
  it('asks for trust, confirms each item with its full command, and offers what it found', async () => {
    use(sandbox(fake.url, {}, { trusted: false }))
    ecoRepo(s.repo, s.home)
    launch({ ...s.env, SSH_TTY: '/dev/pts/9' }, 110, 40)
    await p.waitFor('Do you trust this directory?')
    expect(existsSync(path.join(s.repo, 'mcp-started'))).toBe(false)
    p.write('\r')
    await p.waitFor('Run this MCP server?')
    // A long path may be wrapped anywhere.
    expect(p.screen().replace(/[│\s"]/g, '')).toContain('mcp-server.mjsmodern')
    p.write('\r')
    await p.waitFor('SessionStart')
    expect(p.screen()).toContain('echo start >>')
    p.write('2')
    await p.waitFor('PreToolUse(Bash)')
    p.write('2')
    await p.waitFor('Fake Large')
    p.write('/mcp\r')
    await p.waitFor(/demo .*connected/)
    p.write('\x1b')
    await p.waitFor(() => !p.screen().includes('MCP servers'))
    p.write('/hooks\r')
    await p.waitFor(/echo start.*off/)
    p.write('\x1b')
    await p.waitFor(() => !p.screen().includes('echo start'))
    p.write('/skills\r')
    await p.waitFor(/only-claude.*on/)
    p.write('\x1b')
    await p.waitFor(() => !p.screen().includes('only-claude'))
    p.write('/fi')
    await p.waitFor('Fixes an issue')
    p.write('x 9 low\r')
    await p.waitFor('done')
    expect(JSON.stringify(fake.requests.at(-1)!.body.messages)).toContain('Fix issue 9 with priority low.')
    expect(p.screen()).toContain('/fix 9 low')
    p.write('/doctor\r')
    await p.waitFor('Replaced, ignored or broken')
    p.write('\x03')
    await sleep(100)
    p.write('\x03')
    await p.exit
    expect(existsSync(path.join(s.repo, 'ran.log'))).toBe(false)
  })
  it('opens restricted when trust is declined', async () => {
    use(sandbox(fake.url, {}, { trusted: false }))
    ecoRepo(s.repo, s.home)
    launch({ ...s.env, SSH_TTY: '/dev/pts/9' }, 110, 40)
    await p.waitFor('Do you trust this directory?')
    p.write('\x1b')
    await p.waitFor('Fake Large')
    await say('hi')
    await p.waitFor('done')
    expect(existsSync(path.join(s.repo, 'mcp-started'))).toBe(false)
    expect(existsSync(path.join(s.repo, 'ran.log'))).toBe(false)
  })
})
