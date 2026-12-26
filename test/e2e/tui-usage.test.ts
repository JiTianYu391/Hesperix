import { expect, it } from 'vitest'
import { sandbox } from '../helpers/cli.ts'
import { fake, open, p, say, setup, use } from './harness.ts'

setup()

it('shows the hit rate, the bill, the price of a switch and the reason of a drop', async () => {
  use(sandbox(fake.url, { modelOverrides: { 'fake/fake-large': { price: { input: 2, output: 8, cacheRead: 0.2 } } } }))
  const usage = (cached: number) => ({ input: 50_000, output: 100, cached })
  fake.script = [{ text: 'first', usage: usage(0) }, { text: 'second', usage: usage(45_000) }, { text: 'third', usage: usage(45_000) }, { text: 'fourth', usage: usage(1000) }]
  await open()
  for (const w of ['first', 'second', 'third']) {
    await say(`ask ${w}`)
    await p.waitFor(() => p.screen().split('\n').some(l => l.trim().endsWith(w) && !l.includes('ask')))
  }
  await p.waitFor('cache 60%')
  p.write('/effort\r')
  await p.waitFor('Thinking effort')
  expect(p.screen()).not.toContain('still warm')
  p.write('\x1b[C')
  await p.waitFor(/still warm: after a switch about 50k tokens .* \$0\.090/)
  p.write('\r')
  await p.waitFor('Effort: high')
  await say('ask again')
  await p.waitFor(/fell from 90% to 2%: the effort level changed/)
  await p.waitFor(/cache \d+%/)
  const at = p.find(/cache \d+%/.exec(p.screen())![0])
  p.click(at.x + 1, at.y)
  await p.waitFor('Latest sudden drop')
  // 91,000 of 200,000 tokens were cached: 109,000 × $2 + 91,000 × $0.20 + 400 × $8, per million.
  expect(p.screen()).toContain('$0.239')
  expect(p.screen()).toContain('46%')
  expect(p.screen()).toContain('fourth')
  expect(p.screen()).not.toContain('| fake/fake-large')
  p.write('/model\r')
  await p.waitFor('Choose a model')
})

it('keeps a running turn alive while inspecting panels and switching effort', async () => {
  fake.script = [{ hang: true }]
  await open()
  await say('long turn')
  await p.waitFor(() => fake.requests.length === 1)
  p.write('/usage\r')
  await p.waitFor('No requests have been sent yet.')
  p.write('\x1b')
  await p.waitFor('Keep typing')
  expect(p.screen()).not.toContain('No requests have been sent yet.')
  p.write('/effort\r')
  await p.waitFor('Thinking effort')
  p.write('\x1b[C\r')
  await p.waitFor('Effort: high')
  p.write('/model\r')
  await p.waitFor('Choose a model')
  p.write('\x1b')
  await p.waitFor('Keep typing')
  expect(fake.requests).toHaveLength(1)
  p.write('\x1b')
  await p.waitFor('Interrupted')
})

it('retains only safe retry metadata for /doctor after a transient gateway failure', async () => {
  fake.script = [{ status: 502, body: 'private gateway response' }, { text: 'recovered' }]
  await open()
  await say('retry test')
  await p.waitFor('recovered')
  p.write('/doctor\r')
  await p.waitFor('HTTP 502')
  expect(p.screen()).not.toContain('private gateway response')
})
