import { describe, expect, it } from 'vitest'
import { startPty, terminalRestored } from './pty.ts'

const demo = () => startPty(['dist-dev/demo.js'])

describe('render demo in a pty', () => {
  it('keeps typing, clicking and scrolling alive while the ripple plays', async () => {
    const p = demo()
    await p.waitFor('点我 0')
    const b = p.find('点我')
    p.click(b.x, b.y)
    for (const c of 'hello世界') p.write(c)
    p.mouse(65, 5, 5)
    await p.waitFor('> hello世界')
    await p.waitFor('点我 1')
    await p.waitFor(/^4\. /m)
    expect(p.raw()).toMatch(/48;2;\d+;\d+;\d+/)
    await new Promise(r => setTimeout(r, 1200))
    // Every row is intact once the wave has passed.
    expect(p.screen()).toContain('4. 夕阳沉入地平线 🌇 the quick brown fox 全角ＡＢＣ')
    expect(p.screen()).not.toMatch(/[░▒▓]/)
    const idle = p.raw().length
    await new Promise(r => setTimeout(r, 400))
    expect(p.raw().length).toBe(idle)
    p.write('\x03')
    expect((await p.exit).exitCode).toBe(0)
    expect(terminalRestored(p.raw())).toEqual([])
  })

  it('survives a resize in the middle of the ripple', async () => {
    const p = demo()
    await p.waitFor('点我 0')
    p.write('\r')
    p.resize(60, 20)
    await new Promise(r => setTimeout(r, 1100))
    p.write('ok')
    await p.waitFor('> ok')
    expect(p.screen().split('\n')[0]).toBe('1. 夕阳沉入地平线 🌇 the quick brown fox 全角ＡＢＣ')
    p.write('\x03')
    await p.exit
  })

  it.each([
    ['crash', (p: ReturnType<typeof demo>) => p.write('\x18'), 1],
    // Windows has no signals to send.
    ...(process.platform === 'win32'
      ? []
      : ([
          ['SIGTERM', (p: ReturnType<typeof demo>) => p.kill('SIGTERM'), 143],
          ['SIGINT', (p: ReturnType<typeof demo>) => p.kill('SIGINT'), 130],
        ] as [string, (p: ReturnType<typeof demo>) => void, number][])),
  ])('restores the terminal after %s', async (_n, act, code) => {
    const p = demo()
    await p.waitFor('点我 0')
    act(p)
    expect((await p.exit).exitCode).toBe(code)
    expect(terminalRestored(p.raw())).toEqual([])
  })
})
