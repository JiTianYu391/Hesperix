import { describe, expect, it } from 'vitest'
import { sandbox } from '../helpers/cli.ts'
import { fake, launch, open, p, s, say, setup, sleep, use } from './harness.ts'
import { terminalRestored } from './pty.ts'

setup()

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
  it.skipIf(process.platform === 'win32').each([['SIGTERM', 143], ['SIGINT', 130]] as const)('restores the terminal after %s', async (sig, code) => {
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
    use(sandbox())
    fake.modelsStatus = 401
    launch(s.env, 100, 34)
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
    use(sandbox())
    launch({ ...s.env, DEEPSEEK_API_KEY: 'k', HTTPS_PROXY: 'http://127.0.0.1:1' }, 100, 34)
    await p.waitFor('Found in the environment: DeepSeek')
    await p.waitFor('Enter a model ID')
  })
})
