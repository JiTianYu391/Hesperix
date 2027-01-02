import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { saveCredential, updateConfig } from '../../src/core/config.ts'
import type { AgentEvent } from '../../src/core/events.ts'
import { ModelGone, Runtime } from '../../src/core/runtime.ts'
import { loadSession, repairHistory } from '../../src/core/session.ts'
import { type Message, toolCalls, userText } from '../../src/core/types.ts'
import type { AskPermission } from '../../src/permission/engine.ts'
import { type FakeProvider, type Reply, type Script, startFake } from '../helpers/fake-provider.ts'

let dir: string
let fake: FakeProvider
let events: AgentEvent[]
beforeEach(() => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'hx-agent-')))
  process.env.HESPERIX_HOME = path.join(base, 'home')
  process.env.HESPERIX_RETRY_BASE_MS = '5'
  delete process.env.HESPERIX_IDLE_TIMEOUT_MS
  dir = path.join(base, 'repo')
  execFileSync('git', ['init', '-q', dir])
  events = []
})
afterEach(() => fake?.close())

async function setup(script: Script, o: { ask?: AskPermission | null; protocol?: 'openai' | 'anthropic'; models?: unknown[]; mode?: 'plan' | 'accept-edits' } = {}): Promise<Runtime> {
  fake = await startFake(script, o.models)
  process.env.HESPERIX_MODELS_DEV_URL = `${fake.url}/none`
  const protocol = o.protocol ?? 'openai'
  updateConfig(c => void (c.providers.fake = { protocol, baseURL: protocol === 'openai' ? `${fake.url}/v1` : fake.url }))
  saveCredential('fake', 'sk-fake-key-123456')
  const rt = new Runtime({ cwd: dir, ask: o.ask === undefined ? async () => ({ type: 'once' }) : o.ask, emit: e => events.push(e), ...(o.mode ? { mode: o.mode } : {}) })
  await rt.selectModel({ provider: 'fake', id: 'fake-large' })
  return rt
}
const go = (rt: Runtime, text: string, signal = new AbortController().signal) => rt.run(userText(text), signal)
/** Every tool call must be answered in the next message, or vendors reject the request. */
function valid(ms: Message[]) {
  ms.forEach((m, i) => {
    const ids = toolCalls(m).map(c => c.id)
    if (ids.length) expect(ms[i + 1]!.blocks.flatMap(b => (b.type === 'tool_result' ? [b.id] : [])).sort()).toEqual([...ids].sort())
  })
}
const results = (n: number): string[] => fake.requests[n]!.body.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content)
const types = () => events.map(e => e.type).filter((t, i, a) => t !== a[i - 1])

describe.each(['openai', 'anthropic'] as const)('agent loop over %s', protocol => {
  it('reads, edits, runs a command and finishes', async () => {
    const rt = await setup(
      [
        { thinking: 'look first', calls: [{ name: 'read', input: { path: 'a.txt' } }, { name: 'grep', input: { pattern: 'x' } }] },
        { text: 'Editing.', calls: [{ name: 'edit', input: { path: 'a.txt', old: 'x', new: 'y' } }] },
        { calls: [{ name: 'bash', input: { command: 'cat a.txt | tr y z' } }] },
        { text: 'Done.' },
      ],
      { protocol },
    )
    writeFileSync(path.join(dir, 'a.txt'), 'x\n')
    const r = await go(rt, 'change it')
    expect(r).toMatchObject({ reason: 'done', text: 'Done.', steps: 4, usage: { input: 400, output: 80 } })
    expect(readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('y\n')
    valid(rt.agent.messages)
    const third = fake.requests[3]!.body.messages.at(-1)
    expect(JSON.stringify(third)).toContain('z')
    const names = fake.requests[0]!.body.tools.map((t: any) => t.name ?? t.function.name)
    expect(names).toEqual(['read', 'write', 'edit', 'multi_edit', 'delete', 'glob', 'grep', 'bash', 'git', 'todo', 'web_fetch', 'web_search', 'task', 'orchestrate'])
    // The session file replays to the same conversation and never holds the key.
    const s = loadSession(rt.store.file)
    expect(s.messages).toEqual(JSON.parse(JSON.stringify(rt.agent.messages)))
    expect(readFileSync(rt.store.file, 'utf8')).not.toContain('sk-fake-key')
  })
  it('retries limits and dropped streams without keeping half replies', async () => {
    const rt = await setup([{ status: 429, headers: { 'retry-after': '0' } }, { text: 'half of a long ans', cut: true }, { text: 'whole' }], { protocol })
    expect(await go(rt, 'hi')).toMatchObject({ reason: 'done', text: 'whole' })
    expect(events.filter(e => e.type === 'retry').length).toBe(2)
    expect(rt.agent.messages.length).toBe(2)
  })
  it('stays valid when interrupted while a tool runs, and can go on', async () => {
    const rt = await setup([{ calls: [{ name: 'bash', input: { command: 'sleep 20' } }, { name: 'bash', input: { command: 'echo never > never' } }] }, { text: 'ok' }], { protocol })
    const ac = new AbortController()
    const p = go(rt, 'x', ac.signal)
    while (!events.some(e => e.type === 'tool_start')) await new Promise(r => setTimeout(r, 10))
    ac.abort()
    expect((await p).reason).toBe('aborted')
    valid(rt.agent.messages)
    expect(existsSync(path.join(dir, 'never'))).toBe(false)
    expect((await go(rt, 'again')).reason).toBe('done')
  })
  it('keeps the visible part of an interrupted reply', async () => {
    const rt = await setup([{ text: 'abcdefghijklmnopqrstuvwxyz'.repeat(4), delayMs: 20 }, { text: 'ok' }], { protocol })
    const ac = new AbortController()
    const p = go(rt, 'x', ac.signal)
    while (events.filter(e => e.type === 'text').length < 3) await new Promise(r => setTimeout(r, 5))
    ac.abort()
    expect((await p).reason).toBe('aborted')
    expect(rt.agent.messages.at(-1)).toMatchObject({ role: 'assistant', stop: 'aborted' })
    expect((await go(rt, 'again')).reason).toBe('done')
  })
})

describe('agent', () => {
  it('reports hard errors once, without retrying or dropping parameters', async () => {
    const rt = await setup([{ status: 400, body: '{"error":{"message":"reasoning_effort: max is not allowed"}}' }], { models: [{ id: 'fake-large', effort: { supported_levels: ['low', 'max'] } }] })
    rt.setEffort('max')
    const r = await go(rt, 'x')
    expect(r.reason).toBe('error')
    expect(r.error?.message).toContain('max is not allowed')
    expect(fake.requests.length).toBe(1)
    expect(fake.requests[0]!.body.reasoning_effort).toBe('max')
  })
  it('gives up on a silent server and tries again', async () => {
    process.env.HESPERIX_IDLE_TIMEOUT_MS = '100'
    const rt = await setup([{ hang: true }, { text: 'ok' }])
    expect((await go(rt, 'x')).text).toBe('ok')
  })
  it('explains unusable calls to the model instead of failing', async () => {
    const rt = await setup([{ calls: [{ name: 'fly', input: {} }, { name: 'read', input: {} }, { name: 'read', input: {}, raw: '{"path' }] }, { text: 'ok' }])
    await go(rt, 'x')
    const [a, b, c] = results(1)
    expect(a).toContain('no tool named fly')
    expect(b).toContain('Invalid arguments for read: path')
    expect(c).toContain('not a valid JSON')
  })
  it('asks, passes the reason on, and stops when there is none', async () => {
    const asked: string[] = []
    const answers = [{ type: 'deny', reason: 'use tabs' }, { type: 'deny' }] as const
    const w = { name: 'write', input: { path: 'n', content: 'x' } }
    const rt = await setup([{ calls: [w] }, { calls: [w, w] }, { text: 'never' }], {
      ask: async q => {
        asked.push(`${q.title} ${q.diffs?.[0]?.added}`)
        return answers[asked.length - 1]!
      },
    })
    expect((await go(rt, 'x')).reason).toBe('declined')
    expect(asked).toEqual(['Write(n) 1', 'Write(n) 1'])
    expect(results(1)[0]).toContain('use tabs')
    expect(fake.requests.length).toBe(2)
    expect(existsSync(path.join(dir, 'n'))).toBe(false)
    valid(rt.agent.messages)
  })
  it('denies what needs a question when nobody is there', async () => {
    const rt = await setup([{ calls: [{ name: 'bash', input: { command: 'touch n' } }, { name: 'bash', input: { command: 'ls' } }] }, { text: 'ok' }], { ask: null })
    await go(rt, 'x')
    expect(results(1)[0]).toContain('Not permitted')
    expect(results(1)[1]).not.toContain('Not permitted')
    expect(existsSync(path.join(dir, 'n'))).toBe(false)
  })
  it('does not ask about an edit that cannot be applied', async () => {
    let asked = 0
    const rt = await setup([{ calls: [{ name: 'edit', input: { path: 'missing', old: 'a', new: 'b' } }] }, { text: 'ok' }], { ask: async () => (asked++, { type: 'once' }) })
    await go(rt, 'x')
    expect(asked).toBe(0)
    expect(results(1)[0]).toContain('not found')
  })
  it('sub-agents obey the same permissions and cannot escalate', async () => {
    const asked: (string | undefined)[] = []
    const rt = await setup(
      req => {
        const last = JSON.stringify(req.body.messages.at(-1))
        const sub = req.body.messages[0].content.includes('research agent')
        if (last.includes('MAIN')) return { calls: [{ name: 'task', input: { description: 'look', prompt: 'SUB', agent: 'explore' } }, { name: 'task', input: { description: 'do', prompt: 'SUB' } }] }
        if (last.includes('SUB')) return { calls: [{ name: 'bash', input: { command: `touch ${sub ? 'explore' : 'general'}` } }] }
        return { text: last.includes('Plan mode') || last.includes('计划模式') ? 'refused' : 'fine' }
      },
      { ask: async q => (asked.push(q.agent), { type: 'once' }) },
    )
    await go(rt, 'MAIN')
    expect(existsSync(path.join(dir, 'explore'))).toBe(false)
    expect(existsSync(path.join(dir, 'general'))).toBe(true)
    expect(asked).toEqual(['do'])
    expect(rt.tasks.list.map(t => t.status)).toEqual(['done', 'done'])
    expect(events.some(e => e.type === 'agent')).toBe(true)
  })
  it('tells the model about the mode once, next to the message', async () => {
    const rt = await setup([], { mode: 'plan' })
    await go(rt, 'a')
    await go(rt, 'b')
    const text = fake.requests[1]!.body.messages.filter((m: any) => m.role === 'user').map((m: any) => m.content)
    expect(text[0]).toContain('"plan"')
    expect(text[1]).toBe('b')
    expect(fake.requests[0]!.body.messages[0]).toEqual(fake.requests[1]!.body.messages[0])
  })
  it('delivers messages sent while working', async () => {
    const rt = await setup(async (_, n) => {
      if (n === 0) rt.agent.steer(userText('also this'))
      return n === 0 ? { calls: [{ name: 'glob', input: { pattern: '*' } }] } : { text: 'ok' }
    })
    await go(rt, 'x')
    expect(fake.requests[1]!.body.messages.at(-1)).toEqual({ role: 'user', content: 'also this' })
  })
  it('breaks out of endless repetition', async () => {
    const rt = await setup(() => ({ calls: [{ name: 'glob', input: { pattern: '*' } }] }))
    expect((await go(rt, 'x')).reason).toBe('limit')
    expect(fake.requests.length).toBe(6)
  })
  it('compacts when nearly full and when the vendor says so', async () => {
    const sum = (b: any) => JSON.stringify(b.messages.at(-1)).includes('Write that summary now')
    const rt = await setup((req, n): Reply => (sum(req.body) ? { text: 'SUMMARY' } : n === 0 ? { calls: [{ name: 'glob', input: { pattern: '*' } }], usage: { input: 9000, output: 10 } } : { text: 'after' }), { models: [{ id: 'fake-large', context_length: 10_000 }] })
    expect((await go(rt, 'the task')).text).toBe('after')
    expect(types()).toContain('compact_end')
    const last = fake.requests.at(-1)!.body.messages
    expect(last.length).toBe(2)
    expect(last[1].content).toMatch(/SUMMARY[\s\S]*the task/)
    const s = loadSession(rt.store.file)
    expect(s.messages[0]).toMatchObject({ origin: 'summary' })
    expect(s.history.length).toBeGreaterThan(s.messages.length)
    await fake.close()

    const r2 = await setup((req, n): Reply => (sum(req.body) ? { text: 'S2' } : n === 1 ? { status: 400, body: '{"error":{"message":"maximum context length exceeded"}}' } : { text: 'fine' }))
    await go(r2, 'one')
    expect((await go(r2, 'two')).text).toBe('fine')
    expect(fake.requests.length).toBe(4)
  })
  it('repairs a history that ended in the middle of a call', async () => {
    const call = (id: string) => ({ type: 'tool_call' as const, id, name: 'bash', input: {} })
    const res = (id: string) => ({ type: 'tool_result' as const, id, name: 'bash', text: 'r' })
    const h: Message[] = [userText('a'), { role: 'assistant', blocks: [call('1'), call('2')] }, { role: 'user', blocks: [res('1'), res('zz')] }, { role: 'assistant', blocks: [call('3')] }]
    const fixed = repairHistory(h)
    valid(fixed)
    expect(fixed.length).toBe(5)
    expect(JSON.stringify(fixed)).not.toContain('zz')
  })
  it('steps effort down on a switch, remembers it per model, refuses a vanished model', async () => {
    const lv = (...l: string[]) => ({ effort: { supported_levels: l } })
    const rt = await setup([], { models: [{ id: 'fake-large', ...lv('low', 'high', 'max') }, { id: 'small', ...lv('low', 'medium') }, { id: 'plain' }] })
    rt.setEffort('max')
    const { notice } = await rt.selectModel({ provider: 'fake', id: 'small' })
    expect(rt.effort).toBe('medium')
    expect(notice).toContain('medium')
    await rt.selectModel({ provider: 'fake', id: 'fake-large' })
    expect(rt.effort).toBe('max')
    rt.supercode = true
    expect(rt.effectiveEffort()).toBe('high')
    await go(rt, 'x')
    expect(fake.requests[0]!.body.reasoning_effort).toBe('high')
    await rt.selectModel({ provider: 'fake', id: 'plain' })
    // No declared levels: the default ladder applies, supercode sends xhigh.
    expect(rt.effectiveEffort()).toBe('xhigh')
    await expect(rt.selectModel({ provider: 'fake', id: 'gone' })).rejects.toBeInstanceOf(ModelGone)
  })
  it('removes its own keys from tool output', async () => {
    writeFileSync(path.join(process.env.HESPERIX_HOME ? dir : dir, 'leak'), 'k=sk-fake-key-123456')
    const rt = await setup([{ calls: [{ name: 'read', input: { path: 'leak' } }] }, { text: 'ok' }])
    await go(rt, 'x')
    expect(results(1)[0]).toContain('[key removed]')
  })
})

it('cycles through bypass and executes edits without asking', async () => {
  let asked = false
  const rt = await setup([{ calls: [{ name: 'write', input: { path: 'a.txt', content: 'ok' } }] }, { text: 'done' }],
    { ask: async () => { asked = true; return { type: 'deny' } } })
  expect([rt.cycleMode(), rt.cycleMode(), rt.cycleMode()]).toEqual(['accept-edits', 'plan', 'bypass'])
  await go(rt, 'write')
  expect(asked).toBe(false)
  expect(readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('ok')
  expect(rt.cycleMode()).toBe('default')
})
