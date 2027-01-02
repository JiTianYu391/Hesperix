import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { loadConfig, loadCredentials, saveCredential, updateConfig } from '../../src/core/config.ts'
import type { Message } from '../../src/core/types.ts'
import { clientFor, endpointKey, type ChatRequest, type StreamEvent } from '../../src/providers/client.ts'
import { buildAnthropicBody, toAnthropicMessages } from '../../src/providers/anthropic.ts'
import { buildOpenAIBody, ThinkTags, toOpenAIMessages } from '../../src/providers/openai.ts'
import { type EffortInfo, effortFromApi, effortFromModelsDev, lowerTo, resolveEffort, supercodeEffort } from '../../src/providers/effort.ts'
import { classifyStatus, redact } from '../../src/providers/errors.ts'
import { displayNames, formatModelName } from '../../src/providers/model-name.ts'
import { checkEndpoint, fetchModelList, listModels, type ModelInfo } from '../../src/providers/models.ts'
import { availableEndpoints, type Endpoint, fillURL, findPreset, loadPresets, resolveEndpoint } from '../../src/providers/registry.ts'
import { presetSchema } from '../../src/providers/schema.ts'
import { type FakeProvider, startFake } from '../helpers/fake-provider.ts'

const dir = path.join(import.meta.dirname, '../../src/providers/presets')
let fake: FakeProvider
beforeAll(async () => {
  fake = await startFake()
})
afterAll(() => fake.close())
beforeEach(() => {
  process.env.HESPERIX_HOME = mkdtempSync(path.join(os.tmpdir(), 'hx-prov-'))
  process.env.HESPERIX_MODELS_DEV_URL = `${fake.url}/none`
  fake.requests.length = 0
  fake.modelRequests.length = 0
  fake.modelsStatus = 200
  for (const p of loadPresets().presets) for (const e of p.env) delete process.env[e]
})
const ep = (protocol: 'openai' | 'anthropic' = 'openai', id = 'fake'): Endpoint => resolveEndpoint(id, { protocol, baseURL: protocol === 'openai' ? `${fake.url}/v1` : fake.url }, 'k')

describe('presets', () => {
  it.each(readdirSync(dir))('%s matches the schema', f => {
    const p = presetSchema.parse(JSON.parse(readFileSync(path.join(dir, f), 'utf8')))
    expect(`${p.id}.json`).toBe(f)
    expect(p.keyless || p.env.length > 0).toBe(true)
    for (const v of p.variants) for (const m of v.baseURL.matchAll(/\{(\w+)\}/g)) expect(v.params?.some(x => x.name === m[1])).toBe(true)
  })
  it('keeps the environment-backed Chat endpoint alongside Responses and isolates ChatGPT credentials', () => {
    process.env.OPENAI_API_KEY = 'from-env'
    const cfg = loadConfig()
    cfg.providers = {
      'openai-responses': { preset: 'openai', variant: 'responses' },
      'openai-chatgpt': { preset: 'openai', variant: 'chatgpt' },
    }
    const eps = availableEndpoints(cfg)
    expect(eps.map(e => [e.id, e.apiKey])).toEqual([
      ['openai-responses', 'from-env'], ['openai-chatgpt', undefined], ['openai', 'from-env'],
    ])
  })
  it('covers every vendor in the spec', () => {
    const { presets, problems } = loadPresets()
    expect(problems).toEqual([])
    expect(presets.map(p => p.id).sort()).toEqual(['anthropic', 'claude-agent', 'deepseek', 'gemini', 'glm', 'kimi', 'lmstudio', 'minimax', 'mistral', 'ollama', 'openai', 'openrouter', 'qwen', 'siliconflow', 'volcengine', 'xai'])
  })
  it('fills URL parameters and refuses malformed ones', () => {
    const v = findPreset('qwen')!.variants.find(v => v.id === 'workspace')!
    const params = Object.fromEntries(v.params!.map(p => [p.name, p.options?.[0] ?? p.default ?? 'ws-abc123']))
    expect(fillURL(v, params)).toMatch(/^https:\/\/[^{}]+$/)
    expect(() => fillURL(v, {})).toThrow()
    expect(() => fillURL({ baseURL: 'https://{a}.x', params: [{ name: 'a', label: { zh: 'a', en: 'a' }, pattern: '^[a-z]+$' }] }, { a: 'evil.com/' })).toThrow()
  })
  it('contains no model IDs in source code', () => {
    const bad: string[] = []
    const walk = (d: string) => {
      for (const f of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, f.name)
        if (f.isDirectory()) walk(p)
        else {
          const code = readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, '')
          for (const m of code.matchAll(/['"`/](claude-(opus|sonnet|haiku|fable|\d)[\w.-]*|gpt-\d[\w.-]*|deepseek-(v\d|chat|reasoner|flash)[\w.-]*|gemini-\d[\w.-]*|glm-\d[\w.-]*|kimi-k\d[\w.-]*|qwen\d[\w.-]*|o[134]-mini|grok-\d[\w.-]*|minimax-m\d[\w.-]*)/gi)) bad.push(`${p}: ${m[1]}`)
        }
      }
    }
    walk(path.join(dir, '../..'))
    expect(bad).toEqual([])
  })
})

describe('credentials', () => {
  it('stores keys apart from settings, readable by the owner only', () => {
    saveCredential('deepseek', 'sk-secret')
    updateConfig(c => void (c.providers.deepseek = { preset: 'deepseek' }))
    const base = path.join(process.env.HESPERIX_HOME!, '.hesperix')
    if (process.platform !== 'win32') expect(statSync(path.join(base, 'credentials.json')).mode & 0o777).toBe(0o600)
    expect(readFileSync(path.join(base, 'config.json'), 'utf8')).not.toContain('sk-secret')
    expect(loadCredentials().deepseek).toBe('sk-secret')
  })
  it('offers vendors whose key is in the environment', () => {
    process.env.DEEPSEEK_API_KEY = 'x'
    expect(availableEndpoints(loadConfig()).map(e => e.id)).toEqual(['deepseek'])
    delete process.env.DEEPSEEK_API_KEY
  })
})

describe('model list', () => {
  it('follows Anthropic and generic pagination', async () => {
    const seen: string[] = []
    const s = http.createServer((q, r) => {
      seen.push(q.url!)
      const after = new URL(q.url!, 'http://x').searchParams.get('after_id')
      r.end(JSON.stringify(after === 'm2' ? { data: [{ id: 'm3' }], has_more: false, last_id: 'm3' } : { data: [{ id: 'm1' }, { id: 'm2' }], has_more: true, last_id: 'm2' }))
    })
    await new Promise<void>(r => s.listen(0, r))
    const e = resolveEndpoint('a', { protocol: 'anthropic', baseURL: `http://127.0.0.1:${(s.address() as AddressInfo).port}` }, 'k')
    expect((await fetchModelList(e)).map(m => m.id)).toEqual(['m1', 'm2', 'm3'])
    expect(seen.length).toBe(2)
    s.close()
  })
  it('caches, refreshes on demand and falls back to the old list with a date', async () => {
    fake.models = [{ id: 'one' }]
    const cfg = loadConfig()
    const a = await listModels(ep(), cfg)
    await listModels(ep(), cfg)
    expect(fake.modelRequests.length).toBe(1)
    fake.models = [{ id: 'one' }, { id: 'two' }]
    expect((await listModels(ep(), cfg, { force: true })).models.length).toBe(2)
    fake.modelsStatus = 500
    const c = await listModels(ep(), cfg, { force: true })
    expect(c.models.length).toBe(2)
    expect(c.stale?.error.kind).toBe('server')
    expect(c.fetchedAt).toBeGreaterThanOrEqual(a.fetchedAt)
  })
  it('tells key, address and network problems apart', async () => {
    const cfg = loadConfig()
    fake.modelsStatus = 401
    expect((await checkEndpoint(ep(), cfg)).error?.kind).toBe('auth')
    fake.modelsStatus = 402
    expect((await checkEndpoint(ep(), cfg)).error?.kind).toBe('balance')
    fake.modelsStatus = 404
    expect((await checkEndpoint(ep(), cfg)).unverified).toBe(true)
    expect((await checkEndpoint({ ...ep(), modelsDocumented: true }, cfg)).error?.kind).toBe('not_found')
    expect((await checkEndpoint(resolveEndpoint('x', { protocol: 'openai', baseURL: 'http://127.0.0.1:1' }, 'k'), cfg)).error?.kind).toBe('network')
    expect(classifyStatus(429, 'You exceeded your current quota').kind).toBe('balance')
    expect(redact('bad key sk-abcdefghijklmnop123')).toBe('bad key sk-a…')
  })
  it('hides models that are not for chat', async () => {
    fake.models = ['text-embedding-3', 'whisper-1', 'x-tts', 'dall-e-3', 'chatty', 'bge-m3'].map(id => ({ id }))
    const l = await listModels(ep(), loadConfig())
    expect(l.models.filter(m => m.chat).map(m => m.id)).toEqual(['chatty'])
  })
})

describe('display names', () => {
  it.each([
    ['claude-opus-5-6', 'Claude Opus 5.6'], ['claude-opus-5.6', 'Claude Opus 5.6'], ['anthropic/claude-opus-5.6', 'Claude Opus 5.6'],
    ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5'], ['claude-opus-5', 'Claude Opus 5'], ['deepseek-flash', 'DeepSeek Flash'], ['deepseek-v4-pro', 'DeepSeek V4 Pro'],
    ['gpt-4.1-mini', 'GPT-4.1 Mini'], ['gpt-4o', 'GPT-4o'], ['gpt-4o-2024-08-06', 'GPT-4o'], ['o3-mini', 'o3 Mini'], ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
    ['qwen3.7-max', 'Qwen 3.7 Max'], ['qwen2.5-coder:32b', 'Qwen 2.5 Coder'], ['kimi-k2.6', 'Kimi K2.6'], ['glm-5', 'GLM 5'], ['MiniMax-M2.5', 'MiniMax M2.5'], ['llama-3.3-70b-instruct', 'Llama 3.3 70B Instruct'],
  ])('%s → %s', (id, name) => expect(formatModelName(id)).toBe(name))
  it('prefers alias, then the vendor name, and tells duplicates apart', () => {
    const n = displayNames([{ id: 'gpt-4o' }, { id: 'gpt-4o-2024-08-06' }, { id: 'q:7b' }, { id: 'q:32b' }, { id: 'v', name: 'Vendor Name' }, { id: 'mine', name: 'x' }], { mine: 'My Alias' })
    expect(n.get('gpt-4o')).toBe('GPT-4o')
    expect(n.get('gpt-4o-2024-08-06')).toContain('2024-08-06')
    expect(n.get('q:7b')).not.toBe(n.get('q:32b'))
    expect(n.get('v')).toBe('Vendor Name')
    expect(n.get('mine')).toBe('My Alias')
  })
})

describe('effort', () => {
  const info = (levels: string[], o: Partial<EffortInfo> = {}): EffortInfo => ({ levels, source: 'api', ...o })
  it('parses vendor shapes', () => {
    const sup = (b: boolean) => ({ supported: b })
    expect(effortFromApi({ capabilities: { effort: { supported: true, low: sup(true), high: sup(true), max: sup(true), xhigh: sup(false) }, thinking: { types: { disabled: sup(false) } } } })).toEqual({ levels: ['low', 'high', 'max'], canDisable: false, source: 'api' })
    expect(effortFromApi({ effort: { supported_levels: ['high', 'max'], default_level: 'high' } })).toEqual({ levels: ['high', 'max'], default: 'high', source: 'api' })
    expect(effortFromApi({ reasoning: { supported_efforts: ['xhigh', 'high', 'low'], default_effort: 'high', mandatory: true } })).toEqual({ levels: ['low', 'high', 'xhigh'], default: 'high', canDisable: false, source: 'api' })
    expect(effortFromApi({ reasoning: { supported_efforts: null } })).toBeUndefined()
    expect(effortFromApi({ id: 'x' })).toBeUndefined()
    expect(effortFromModelsDev({ reasoning_options: [{ type: 'effort', values: ['low', 'ultra'] }, { type: 'toggle' }] })).toEqual({ levels: ['low', 'ultra'], canDisable: true, source: 'models.dev' })
  })
  it('uses API, then models.dev, then the user', () => {
    const u = { levels: ['low'] }
    expect(resolveEffort(info(['high']), info(['max'], { source: 'models.dev' }), u)?.levels).toEqual(['high'])
    expect(resolveEffort(undefined, undefined, u)?.source).toBe('config')
    expect(resolveEffort(undefined, undefined, undefined)).toEqual({ levels: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium', source: 'default' })
    expect(resolveEffort(undefined, undefined, undefined, false)).toBeUndefined()
    expect(resolveEffort(info([]), info([], { source: 'models.dev' }), undefined)?.source).toBe('default')
  })
  it('steps down when the new model lacks a level', () => {
    expect(lowerTo(info(['low', 'medium', 'high']), 'max')).toBe('high')
    expect(lowerTo(info(['low', 'max']), 'high')).toBe('low')
    expect(lowerTo(info(['ultra', 'high']), 'ultra')).toBe('ultra')
    expect(lowerTo(undefined, 'high')).toBeUndefined()
  })
  it('never sends the word supercode', () => {
    expect(supercodeEffort(info(['low', 'high', 'xhigh', 'max']))).toBe('xhigh')
    expect(supercodeEffort(info(['low', 'high', 'max']))).toBe('high')
    expect(supercodeEffort(info(['foo', 'bar'], { default: 'bar' }))).toBe('bar')
    expect(supercodeEffort(undefined)).toBeUndefined()
  })
})

const model: ModelInfo = { id: 'fake-large', label: 'Fake', chat: true, maxOutput: 1000 }
const req = (e: Endpoint, messages: Message[], o: Partial<ChatRequest> = {}): ChatRequest => ({ endpoint: e, model, system: 'sys', messages, tools: [{ name: 't', description: 'd', schema: { type: 'object' } }], ...o })
const user = (text: string): Message => ({ role: 'user', blocks: [{ type: 'text', text }] })
async function collect(r: ChatRequest) {
  const events: StreamEvent[] = []
  for await (const e of (await clientFor(r.endpoint)).stream(r)) events.push(e)
  const done = events.at(-1)!
  if (done.type !== 'done') throw new Error('no done event')
  return { events, message: done.message }
}

describe.each(['openai', 'anthropic'] as const)('%s protocol', protocol => {
  it('streams thinking, text and tool calls, then replays them', async () => {
    fake.script = [{ thinking: 'let me think', text: '你好，world', calls: [{ name: 't', input: { a: 1 } }, { name: 't', input: { b: [2] } }] }, { text: 'ok' }]
    const e = ep(protocol)
    const { events, message } = await collect(req(e, [user('hi')]))
    expect(message.blocks).toMatchObject([{ type: 'thinking', text: 'let me think' }, { type: 'text', text: '你好，world' }, { type: 'tool_call', input: { a: 1 } }, { type: 'tool_call', input: { b: [2] } }])
    expect(message.stop).toBe('tool_use')
    expect(message.usage).toMatchObject({ input: 100, output: 20 })
    expect(events.filter(e => e.type === 'text').length).toBeGreaterThan(1)
    const results: Message = { role: 'user', blocks: message.blocks.flatMap(b => (b.type === 'tool_call' ? [{ type: 'tool_result' as const, id: b.id, name: b.name, text: 'r' }] : [])) }
    await collect(req(e, [user('hi'), message, results]))
    const sent = fake.requests[1]!.body.messages
    if (protocol === 'anthropic') {
      expect(sent[1].content[0]).toEqual({ type: 'thinking', thinking: 'let me think', signature: 'sig-0' })
      expect(sent[2].content.map((c: any) => c.type)).toEqual(['tool_result', 'tool_result'])
      expect(fake.requests[0]!.headers.authorization).toBe('Bearer k')
    } else {
      expect(sent[2]).toMatchObject({ role: 'assistant', reasoning_content: 'let me think', content: '你好，world' })
      expect(sent.slice(3).map((m: any) => m.role)).toEqual(['tool', 'tool'])
    }
  })
  it('reports broken arguments instead of guessing', async () => {
    fake.script = [{ calls: [{ name: 't', input: {}, raw: '{"a": [1, ' }] }]
    const { message } = await collect(req(ep(protocol), [user('x')]))
    expect(message.blocks[0]).toMatchObject({ type: 'tool_call', input: {}, invalid: '{"a": [1, ' })
  })
  it('classifies failures', async () => {
    const kind = async (r: object) => {
      fake.requests.length = 0
      fake.script = [r]
      return collect(req(ep(protocol), [user('x')])).then(() => 'none', e => e.kind)
    }
    expect(await kind({ text: 'half a repl', cut: true })).toMatch(/interrupted|network/)
    expect(await kind({ status: 429, headers: { 'retry-after': '3' } })).toBe('rate_limit')
    expect(await kind({ status: 400, body: '{"error":{"message":"prompt is too long: 9 tokens"}}' })).toBe('context')
    expect(await kind({ status: 503 })).toBe('server')
    expect(await kind({ status: 400, body: '{"error":{"message":"reasoning_effort not supported"}}' })).toBe('bad_request')
  })
  it('stops when aborted', async () => {
    fake.script = [{ hang: true }]
    const c = new AbortController()
    setTimeout(() => c.abort(), 80)
    await expect(collect(req(ep(protocol), [user('x')], { signal: c.signal }))).rejects.toMatchObject({ kind: 'aborted' })
  })
})

describe('request bodies', () => {
  const preset = (id: string) => resolveEndpoint(id, { preset: id }, 'k')
  it('DeepSeek and Anthropic carry effort in their own fields', () => {
    expect(buildOpenAIBody(req(preset('deepseek'), [user('x')], { effort: 'max' }))).toMatchObject({ reasoning_effort: 'max', max_tokens: 1000 })
    const b = buildAnthropicBody(req(preset('anthropic'), [user('x')], { effort: 'xhigh' }))
    expect(b).toMatchObject({ output_config: { effort: 'xhigh' }, thinking: { type: 'adaptive', display: 'summarized' } })
    expect(b).not.toHaveProperty('temperature')
    for (const id of ['deepseek', 'anthropic']) {
      const body = id === 'deepseek' ? buildOpenAIBody(req(preset(id), [user('x')])) : buildAnthropicBody(req(preset(id), [user('x')]))
      expect(JSON.stringify(body)).not.toContain('effort')
    }
  })
  it('drops payloads that belong to another endpoint', () => {
    const m: Message = { role: 'assistant', blocks: [{ type: 'thinking', text: 'z' }, { type: 'text', text: 'hi' }], raw: { endpoint: 'other', model: 'm', content: [{ type: 'thinking', thinking: 'z', signature: 's' }] } }
    expect(toAnthropicMessages([user('a'), m], endpointKey(ep('anthropic')))[1]!.content).toEqual([{ type: 'text', text: 'hi' }])
    expect(toOpenAIMessages('s', [m], { replayReasoning: null }, 'k')[1]).toEqual({ role: 'assistant', content: 'hi' })
  })
  it('separates <think> tags split across chunks', () => {
    const t = new ThinkTags()
    const r = ['<th', 'ink>ab', 'c</thi', 'nk>\n\nhel', 'lo <think>'].map(s => t.push(s))
    expect(r.map(x => x.thinking).join('')).toBe('abc')
    expect(r.map(x => x.text).join('') + t.end()).toBe('hello <think>')
    const u = new ThinkTags()
    expect(u.push('<b>x').text).toBe('<b>x')
  })
})
