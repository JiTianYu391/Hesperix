import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CacheWatch, changed, costOf, planPrune, PrefixGate, printOf, REMOVED } from '../../src/core/cache.ts'
import { saveCredential, updateConfig } from '../../src/core/config.ts'
import type { AgentEvent } from '../../src/core/events.ts'
import { outputsDir } from '../../src/core/outputs.ts'
import { Runtime } from '../../src/core/runtime.ts'
import type { Message } from '../../src/core/types.ts'
import { userText } from '../../src/core/types.ts'
import { usageText } from '../../src/core/usage-text.ts'
import { buildAnthropicBody } from '../../src/providers/anthropic.ts'
import { describeModels } from '../../src/providers/models.ts'
import { buildOpenAIBody } from '../../src/providers/openai.ts'
import { resolveEndpoint } from '../../src/providers/registry.ts'
import { type FakeProvider, type Script, startFake } from '../helpers/fake-provider.ts'

let repo: string
let fake: FakeProvider
let events: AgentEvent[]
const never = new AbortController().signal
beforeEach(() => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'hx-cache-')))
  process.env.HESPERIX_HOME = path.join(base, 'home')
  process.env.HESPERIX_RETRY_BASE_MS = '5'
  repo = path.join(base, 'repo')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  writeFileSync(path.join(repo, 'a.txt'), 'alpha\nbeta\n')
  events = []
})
afterEach(() => fake?.close())

async function start(script: Script, protocol: 'openai' | 'anthropic' = 'openai', price?: object): Promise<Runtime> {
  fake = await startFake(script)
  process.env.HESPERIX_MODELS_DEV_URL = `${fake.url}/none`
  updateConfig(c => {
    c.providers.fake = { name: 'Fake', protocol, baseURL: protocol === 'openai' ? `${fake.url}/v1` : fake.url }
    if (price) c.modelOverrides['fake/fake-large'] = { price: price as never }
  })
  saveCredential('fake', 'sk-test-key-123456')
  return again()
}
async function again(): Promise<Runtime> {
  const rt = new Runtime({ cwd: repo, mode: 'accept-edits', allow: ['Bash(*)'], ask: null, emit: e => void events.push(e) })
  await rt.selectModel({ provider: 'fake', id: 'fake-large' })
  return rt
}

/** The content of a request in the order vendors read it, without the cache marks. */
function parts(body: any): string[] {
  const text = (x: any): any => {
    if (Array.isArray(x) && x.every(p => p.type === 'text' && Object.keys(p).every(k => ['type', 'text', 'cache_control'].includes(k)))) return x.map(p => p.text).join('\u0000')
    return x
  }
  const clean = (x: any): any => (Array.isArray(x) ? x.map(clean) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'cache_control').map(([k, v]) => [k, clean(v)])) : x)
  const blocks = body.messages.flatMap((m: any) => (Array.isArray(m.content) && text(m.content) === m.content ? m.content.map((b: any) => ({ role: m.role, b })) : [{ ...m, content: text(m.content) }]))
  return [JSON.stringify(clean(body.tools)), JSON.stringify(clean(text(body.system ?? ''))), ...blocks.map((b: any) => JSON.stringify(clean(b)))]
}
const isPrefix = (a: string[], b: string[]) => {
  a.forEach((x, i) => expect(b[i], `part ${i}`).toBe(x))
  expect(b.length).toBeGreaterThan(a.length)
}

describe('requests only ever grow', () => {
  it.each(['openai', 'anthropic'] as const)('over 20 turns with every kind of change (%s)', async protocol => {
    let turn = 0
    const rt = await start((_, n) => {
      const last = n % 3
      if (last === 0) return { thinking: `t${n}`, text: `looking ${n}`, calls: [{ name: 'read', input: { path: 'a.txt' } }, { name: 'bash', input: { command: `echo ${n}` } }] }
      if (last === 1) return { calls: [{ name: 'write', input: { path: `f${n}.txt`, content: 'x' } }] }
      return { text: `done ${n}` }
    }, protocol)
    for (turn = 0; turn < 20; turn++) {
      if (turn === 4) rt.permissions.mode = 'plan'
      if (turn === 6) rt.permissions.mode = 'default'
      if (turn === 8) rt.permissions.mode = 'accept-edits'
      if (turn === 10) writeFileSync(path.join(repo, 'a.txt'), 'changed\n')
      await rt.run(userText(`turn ${turn}`), never)
    }
    const all = fake.requests.map(r => parts(r.body))
    expect(all).toHaveLength(60)
    for (let i = 1; i < all.length; i++) isPrefix(all[i - 1]!, all[i]!)
    // Asking for the summary goes on from the same beginning.
    fake.script = [{ text: 'the summary' }, { text: 'ok' }]
    fake.requests.length = 0
    await rt.agent.compact(never)
    isPrefix(all.at(-1)!, parts(fake.requests[0]!.body))
  })

  it('keeps the system prompt free of what changes, and the same after resuming', async () => {
    const rt = await start([{ text: 'one' }, { text: 'two' }])
    await rt.run(userText('hi'), never)
    const first = parts(fake.requests[0]!.body)
    expect(first.join()).toMatch(/Today is \d{4}/)
    expect(fake.requests[0]!.body.messages[0].content).not.toMatch(/Today is|Uncommitted/)
    writeFileSync(path.join(repo, 'new.txt'), 'x')
    const b = await again()
    b.resume(b.sessions()[0]!.file)
    await b.run(userText('more'), never)
    isPrefix(first, parts(fake.requests[1]!.body))
  })

  it('drops signed thinking when a session is resumed under another system prompt', async () => {
    const rt = await start([{ thinking: 'secret', text: 'one' }, { text: 'two' }, { text: 'three' }], 'anthropic')
    await rt.run(userText('hi'), never)
    const file = rt.sessions()[0]!.file
    const same = await again()
    same.resume(file)
    await same.run(userText('more'), never)
    expect(JSON.stringify(fake.requests[1]!.body.messages)).toContain('secret')
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll(/("t":"prefix","hash":")[^"]+/g, '$1other'))
    const b = await again()
    b.resume(file)
    await b.run(userText('more'), never)
    expect(JSON.stringify(fake.requests[2]!.body.messages)).not.toContain('secret')
    expect(JSON.stringify(fake.requests[2]!.body.messages)).toContain('one')
  })

  it('tells the mode and the date again after compaction', async () => {
    const rt = await start([{ text: 'one' }, { text: 'summary' }, { text: 'two' }])
    rt.permissions.mode = 'plan'
    await rt.run(userText('hi'), never)
    await rt.agent.compact(never)
    await rt.run(userText('go'), never)
    expect(JSON.stringify(fake.requests[2]!.body.messages)).toMatch(/Today is[\s\S]*now \\"plan\\"/)
  })
})

describe('vendor settings', () => {
  const model = { id: 'm', label: 'm', chat: true }
  const messages: Message[] = [userText('a'), { role: 'assistant', blocks: [{ type: 'text', text: 'b' }] }, userText('c')]
  const req = (preset: string, m: object = model) => ({ endpoint: resolveEndpoint('x', { preset }, 'k'), model: m as never, system: 'S', messages, tools: [], cacheKey: 'conv-1' })
  it('marks system, the previous and the current end for Anthropic', () => {
    const b = buildAnthropicBody(req('anthropic'))
    expect(b.system).toEqual([{ type: 'text', text: 'S', cache_control: { type: 'ephemeral' } }])
    expect(b.cache_control).toEqual({ type: 'ephemeral' })
    expect(b.messages.map(m => JSON.stringify(m.content).includes('cache_control'))).toEqual([true, false, false])
  })
  it('shares the last tool boundary across system prompts only for supporting endpoints', () => {
    const tools = ['read', 'edit'].map(name => ({ name, description: name, schema: { type: 'object' } }))
    const body = buildAnthropicBody({ ...req('anthropic'), tools })
    expect(body.tools?.map(t => t.cache_control)).toEqual([undefined, { type: 'ephemeral' }])
    const endpoint = resolveEndpoint('d', { preset: 'deepseek', variant: 'anthropic' }, 'k')
    expect(JSON.stringify(buildAnthropicBody({ ...req('deepseek'), endpoint, tools }))).not.toContain('cache_control')
  })
  it('sends the conversation ID where the vendor wants it', () => {
    expect(buildOpenAIBody(req('openai')).prompt_cache_key).toBe('conv-1')
    expect(buildOpenAIBody(req('kimi')).prompt_cache_key).toBe('conv-1')
    expect(buildOpenAIBody(req('openrouter')).session_id).toBe('conv-1')
    for (const p of ['deepseek', 'qwen', 'glm']) expect(JSON.stringify(buildOpenAIBody(req(p)))).not.toContain('conv-1')
  })
  it('marks breakpoints through OpenRouter only for models that charge for writing', () => {
    expect(JSON.stringify(buildOpenAIBody(req('openrouter')))).not.toContain('cache_control')
    const b = buildOpenAIBody(req('openrouter', { ...model, price: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1.25 } })) as any
    expect(b.messages.map((m: any) => JSON.stringify(m).includes('cache_control'))).toEqual([true, true, false, true])
  })
  it('shares an opaque routing key for matching OpenAI prefixes across fresh sessions', async () => {
    const rt = await start([{ text: 'one' }, { text: 'two' }])
    rt.selected!.endpoint.adapter = resolveEndpoint('openai', { preset: 'openai' }, 'k').adapter
    await rt.run(userText('private A'), never)
    const first = rt.store.id
    rt.newSession()
    expect(rt.store.id).not.toBe(first)
    await rt.run(userText('private B'), never)
    const keys = fake.requests.map(r => r.body.prompt_cache_key)
    expect(keys[0]).toMatch(/^hx-[a-zA-Z0-9_-]{16}$/)
    expect(keys).toEqual([keys[0], keys[0]])
  })
  it('sends the xAI header and reads every way of reporting', async () => {
    const rt = await start([{ text: 'x' }])
    Object.assign(rt.selected!.endpoint.adapter, { cacheKey: { header: 'x-grok-conv-id' } })
    await rt.run(userText('hi'), never)
    expect(fake.requests[0]!.headers['x-grok-conv-id']).toBe(rt.store.id)
  })
})

describe('prices', () => {
  it('come from the vendor list, then models.dev, then the user', () => {
    const e = resolveEndpoint('x', { preset: 'openrouter' }, 'k')
    const cfg = { aliases: {}, modelOverrides: { 'x/c': { price: { input: 9, output: 9 } } } }
    const dev = { b: { id: 'b', cost: { input: 2, output: 6, cache_read: 0.5, cache_write: 0, tiers: [{ input: 4, output: 12, cache_read: 1, tier: { type: 'context', size: 200_000 } }] } } }
    const [a, b, c, d] = describeModels(e, [{ id: 'a', pricing: { prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002', input_cache_write: '0.000005' } }, { id: 'b' }, { id: 'c' }, { id: 'd', pricing: { prompt: '-1', completion: '-1' } }], dev, cfg)
    expect(a!.price).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 })
    expect(b!.price).toEqual({ input: 2, output: 6, cacheRead: 0.5, tiers: [{ input: 4, output: 12, cacheRead: 1, over: 200_000 }] })
    expect(c!.price).toEqual({ input: 9, output: 9 })
    expect(d!.price).toBeUndefined()
    expect(b!.context).toBe(262144)
    expect(describeModels(e, [{ id: 'b' }], {}, { ...cfg, defaultContext: 524288 })[0]!.context).toBe(524288)
    expect(costOf(a!.price, { input: 1_000_000, output: 100_000, cacheRead: 800_000, cacheWrite: 100_000 })).toBeCloseTo(0.4 + 0.16 + 0.5 + 2)
    expect(costOf(b!.price, { input: 300_000, output: 0, cacheRead: 200_000 })).toBeCloseTo(0.4 + 0.2)
  })
})

describe('sudden drops', () => {
  const base = { endpoint: { id: 'e' }, model: { id: 'm' }, effort: 'low', tools: [{ name: 't', description: '', schema: {} }], system: 's', messages: [userText('a'), userText('b')] } as any
  const p = (o: object = {}) => printOf({ ...base, ...o })
  it('names the part that changed', () => {
    expect(changed(p(), p({ messages: [...base.messages, userText('c')] }))).toBeUndefined()
    expect(changed(p(), p({ system: 'z' }))?.cause).toBe('system')
    expect(changed(p(), p({ tools: [] }))?.cause).toBe('tools')
    expect(changed(p(), p({ model: { id: 'n' } }))?.cause).toBe('model')
    expect(changed(p(), p({ effort: 'high' }))?.cause).toBe('effort')
    expect(changed(p(), p({ messages: [userText('a'), userText('x')] }))).toEqual({ cause: 'history', at: 1 })
  })
  it('reports once per cause, and tells expiry from a miss at the vendor', () => {
    const w = new CacheWatch()
    const hot = { input: 10_000, output: 1, cacheRead: 9500 }
    const cold = { input: 10_100, output: 1, cacheRead: 0 }
    w.record(p(), hot, 5, 0)
    expect(w.record(p(), hot, 5, 1000)).toBeUndefined()
    expect(w.record(p({ system: 'new' }), cold, 5, 2000)).toMatchObject({ cause: 'system', tokens: 10_000 })
    w.record(p(), hot, 5, 3000)
    w.record(p(), hot, 5, 3500)
    expect(w.record(p(), cold, 5, 3500 + 6 * 60_000)?.cause).toBe('idle')
    w.record(p(), hot, 5, 400_000)
    w.record(p(), hot, 5, 400_100)
    expect(w.record(p(), cold, 5, 400_200)?.cause).toBe('vendor')
    w.record(p(), hot, 5, 400_300)
    expect(w.record(p(), cold, 5, 400_400)).toBeUndefined()
    // Vendors that report nothing are not accused of anything.
    const q = new CacheWatch()
    q.record(p(), { input: 10_000, output: 1 }, 5)
    expect(q.record(p({ system: 'x' }), { input: 10_000, output: 1 }, 5)).toBeUndefined()
  })
})

describe('long outputs', () => {
  it('keeps head and tail, stores the rest where the model may read it', async () => {
    const rt = await start([{ calls: [{ name: 'bash', input: { command: 'seq 1 20000; echo sk-test-key-123456' } }] }, { text: 'ok' }])
    await rt.run(userText('go'), never)
    const text = fake.requests[1]!.body.messages.at(-1).content as string
    expect(text.length).toBeLessThan(17_000)
    expect(text).toMatch(/^1\n2\n/)
    expect(text).toContain('20000')
    const file = /full text is in (\S+\.txt)/.exec(text)![1]!
    expect(file.startsWith(outputsDir(repo))).toBe(true)
    const full = readFileSync(file, 'utf8')
    expect(full).toContain('\n12345\n')
    expect(full).not.toContain('sk-test-key')
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(rt.permissions.check({ kind: 'read', paths: [file] }).type).toBe('allow')
  })

  it('does not repeat a file that is still in the conversation', async () => {
    writeFileSync(path.join(repo, 'big.txt'), Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join('\n'))
    const read = (o: object = {}) => ({ calls: [{ name: 'read', input: { path: 'big.txt', ...o } }] })
    const rt = await start([read(), read({ offset: 10, limit: 5 }), read({ offset: 10, limit: 5 }), read({ offset: 1001 }), read(), { calls: [{ name: 'edit', input: { path: 'big.txt', old_text: 'line 5\n', new_text: 'LINE 5\n', old_string: 'line 5\n', new_string: 'LINE 5\n', old: 'line 5\n', new: 'LINE 5\n' } }] }, read({ limit: 10 }), { text: 'x' }, { text: 'summary' }, read({ limit: 10 }), { text: 'x' }])
    await rt.run(userText('go'), never)
    const got = () => fake.requests.at(-1)!.body.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content as string)
    const r = got()
    expect(r[0]).toMatch(/1000\tline 1000[\s\S]*Lines 1-1000 of 3000/)
    expect(r[1]).toMatch(/^Unchanged: lines 10-14/)
    // Whoever insists gets the text.
    expect(r[2]).toMatch(/^10\tline 10/)
    expect(r[3]).toMatch(/^1001\tline 1001/)
    expect(r[4]).toMatch(/^1\tline 1\n/)
    expect(r[6]).toContain('LINE 5')
    await rt.agent.compact(never)
    await rt.run(userText('again'), never)
    expect(got()[0]).toContain('LINE 5')
  })
})

describe('taking results out', () => {
  const price = { input: 1, output: 4, cacheRead: 0.25 }
  const big = (id: string, n = 70_000): Message[] => [
    { role: 'assistant', blocks: [{ type: 'tool_call', id, name: 'bash', input: {} }] },
    { role: 'user', blocks: [{ type: 'tool_result', id, name: 'bash', text: 'x'.repeat(n) }] },
  ]
  const history = [userText('q'), ...big('a'), ...big('b'), ...big('c')]
  it('follows the formula', () => {
    // 40k tokens out, 20k after them: 40k × 0.25 × n against 20k × 0.75.
    expect(planPrune(history, { price, further: 1, cold: false })).toBeUndefined()
    const p = planPrune(history, { price, further: 3, cold: false })!
    expect(p.ids).toEqual(['a', 'b'])
    expect(p.gain).toBeCloseTo((p.removed * 0.25 * 3 - 20_100 * 0.75) / 1e6, 3)
    expect(planPrune(history, { price: undefined, further: 50, cold: false })).toBeUndefined()
    // Very cheap hits: keeping is almost free.
    expect(planPrune(history, { price: { input: 1, output: 1, cacheRead: 0.01 }, further: 30, cold: false })).toBeUndefined()
    // After expiry everything is paid again anyway.
    expect(planPrune(history, { price, further: 1, cold: true })).toBeDefined()
  })
  it('leaves everything before signed thinking alone', () => {
    const signed: Message = { role: 'assistant', blocks: [{ type: 'text', text: 'x' }], raw: { endpoint: 'e', model: 'm', content: [{ type: 'thinking', thinking: '', signature: 's' }] } }
    expect(planPrune([...history, signed], { price, further: 50, cold: true })).toBeUndefined()
  })
  it('does it in a running conversation and remembers it', async () => {
    writeFileSync(path.join(repo, 'run.sh'), 'seq 1 3000')
    const rt = await start((_, n) => (n < 40 ? { calls: [{ name: 'bash', input: { command: `echo ${n}; sh run.sh` } }], usage: { input: 1000, output: 10 } } : { text: 'end' }), 'openai', price)
    await rt.run(userText('go'), never)
    const ms = fake.requests.at(-1)!.body.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content as string)
    expect(ms[0]!.startsWith(REMOVED)).toBe(true)
    expect(ms.at(-1)!.startsWith('39')).toBe(true)
    expect(existsSync(/text is in (\S+\.txt)/.exec(ms[0]!)![1]!)).toBe(true)
    const b = await again()
    const s = b.resume(b.sessions()[0]!.file)
    expect(JSON.stringify(b.agent.messages)).toContain(REMOVED.slice(1))
    // The screen still has the original.
    expect(JSON.stringify(s.history[2]!.message)).toContain('2999')
  })
})

describe('the first of several', () => {
  it('goes ahead until it has an answer, or five seconds', async () => {
    const g = new PrefixGate(60)
    const order: string[] = []
    const go = await g.enter('k', 5, never)
    const b = g.enter('k', 5, never).then(() => order.push('b'))
    await new Promise(r => setTimeout(r, 15))
    order.push('answer')
    go()
    await b
    expect(order).toEqual(['answer', 'b'])
    await g.enter('k', 5, never)
    await g.enter('other', 5, never)
    const t0 = Date.now()
    await g.enter('other', 5, never)
    expect(Date.now() - t0).toBeGreaterThan(40)
  })
  it('holds sub-agents back that share a beginning', async () => {
    const at: { t: number; sub: boolean }[] = []
    const rt = await start(async (req, n) => {
      const sub = JSON.stringify(req.body.messages[0]).includes('research agent')
      at.push({ t: Date.now(), sub })
      if (n === 0) return { calls: [1, 2, 3].map(i => ({ name: 'task', input: { agent: 'explore', type: 'explore', name: `n${i}`, description: `n${i}`, prompt: `p${i}` } })) }
      if (sub) await new Promise(r => setTimeout(r, 80))
      return { text: 'r', usage: { input: 100, output: 1 } }
    })
    await rt.run(userText('go'), never)
    const subs = at.filter(x => x.sub).map(x => x.t)
    expect(subs).toHaveLength(3)
    expect(subs[1]! - subs[0]!).toBeGreaterThanOrEqual(75)
    expect(subs[2]! - subs[1]!).toBeLessThan(75)
    const s = fake.requests.filter(r => JSON.stringify(r.body.messages[0]).includes('research agent')).map(r => JSON.stringify([r.body.tools, r.body.messages[0]]))
    expect(new Set(s).size).toBe(1)
    // Sub-agents count in the bill.
    expect(rt.ledger.rows.get('fake/fake-large')!.requests).toBe(5)
    expect(usageText(rt)).toMatch(/fake\/fake-large.*5/)
    expect(usageText(rt)).not.toContain('|')
  })
})

it('says what a switch costs while the cache is warm', async () => {
  const rt = await start([{ text: 'x', usage: { input: 50_000, output: 10 } }], 'openai', { input: 2, output: 8, cacheRead: 0.2 })
  await rt.run(userText('hi'), never)
  rt.agent.cache.newest = { input: 50_000, output: 10, cacheRead: 40_000 }
  expect(rt.switchCost()).toMatch(/50k tokens.*\$0\.090/)
  rt.agent.cache.newest = { input: 50_000, output: 10 }
  expect(rt.switchCost()).toBeUndefined()
})

describe('reusing cached prefixes across tool calls and restarts', () => {
  it('replays exact DeepSeek argument bytes and reasoning after resume and uses native hit counters', async () => {
    const raw = '{ "path" : "a\\u002etxt" }'
    const rt = await start([
      { thinking: 'checking', calls: [{ name: 'read', input: {}, raw }] },
      { text: 'ok', usage: { input: 100, output: 7, cached: 0, hit: 82 } },
      { text: 'again' },
    ])
    const adapter = resolveEndpoint('d', { preset: 'deepseek' }, 'k').adapter
    rt.selected!.endpoint.adapter = adapter
    await rt.run(userText('check'), never)
    expect(rt.agent.cache.newest?.cacheRead).toBe(82)
    const body = fake.requests[1]!.body
    expect(body.messages[2]).toMatchObject({ reasoning_content: 'checking', tool_calls: [{ function: { arguments: raw } }] })
    expect(body.messages[3].content).toContain('alpha')
    const b = await again()
    b.selected!.endpoint.adapter = adapter
    b.resume(rt.store.file)
    await b.run(userText('continue'), never)
    isPrefix(parts(body), parts(fake.requests[2]!.body))
  })

  it('keeps large warm tool results on resume, and prunes after idle expiry', async () => {
    const rt = await start([{ text: 'first' }, { text: 'second' }, { text: 'pressure' }, { text: 'third' }], 'openai', { input: 1, output: 1, cacheRead: 0.25 })
    const adapter = resolveEndpoint('d', { preset: 'deepseek' }, 'k').adapter
    rt.selected!.endpoint.adapter = adapter
    const history: Message[] = [userText('question')]
    for (const id of ['a', 'b', 'c']) history.push(
      { role: 'assistant', blocks: [{ type: 'tool_call', id, name: 'read', input: { path: id } }] },
      { role: 'user', blocks: [{ type: 'tool_result', id, name: 'read', text: id.repeat(45_000) }] },
    )
    expect(planPrune(history, { price: rt.selected!.info.price, cold: false, further: 3 })).toBeDefined()
    for (const m of history) rt.store.message(m)
    rt.agent.load([...history])
    await rt.run(userText('first'), never)
    const first = fake.requests[0]!.body
    expect(first.messages[3].content).toHaveLength(45_000)
    const b = await again()
    b.selected!.endpoint.adapter = adapter
    b.resume(rt.store.file)
    await b.run(userText('more'), never)
    isPrefix(parts(first), parts(fake.requests[1]!.body))
    // Even a warm history should make room before an otherwise necessary compaction.
    const pressure = await again()
    pressure.selected!.endpoint.adapter = adapter
    pressure.selected!.info.context = 45_000
    pressure.agent.load([...history])
    await pressure.run(userText('pressure'), never)
    expect(fake.requests[2]!.body.messages[3].content).toContain(REMOVED)
    const c = await again()
    c.selected!.endpoint.adapter = adapter
    const file = rt.store.file
    writeFileSync(file, readFileSync(file, 'utf8').replace(/"at":\d+/g, '"at":1'))
    c.resume(file)
    await c.run(userText('cold'), never)
    expect(fake.requests[3]!.body.messages[3].content).toContain(REMOVED)
  })
})
