import type { Query, query } from '@anthropic-ai/claude-agent-sdk'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import type { Server } from '@modelcontextprotocol/server'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadConfig } from '../../src/core/config.ts'
import { userText } from '../../src/core/types.ts'
import * as agent from '../../src/providers/claude-agent.ts'
import { type ChatRequest } from '../../src/providers/client.ts'
import { checkEndpoint, describeModels, listModels } from '../../src/providers/models.ts'
import { availableEndpoints, endpointAddress, resolveEndpoint } from '../../src/providers/registry.ts'

beforeEach(() => vi.stubEnv('HESPERIX_HOME', mkdtempSync(path.join(tmpdir(), 'hx-sdk-'))))
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})
const endpoint = resolveEndpoint('local', { protocol: 'claude-agent', headers: { test: 'ignored' } }, 'ignored')
const request = (): ChatRequest => ({
  conversationId: 'main', endpoint, model: { id: 'alias', label: 'Alias', chat: true }, system: 'host prompt',
  messages: [userText('hello')], tools: [{ name: 'local.' + 'x'.repeat(80), description: 'x'.repeat(3000), schema: { type: 'object' } }],
})
const fake = (init: unknown, close = vi.fn()): typeof query => () => ({ initializationResult: async () => init, close }) as unknown as Query

it('resolves keyless local entries, probes aliases and uses resolved metadata', async () => {
  const cfg = loadConfig()
  cfg.providers.local = { preset: 'claude-agent' }
  expect(availableEndpoints(cfg)).toContainEqual(endpoint)
  expect(endpoint).toMatchObject({ keyless: true, apiKey: undefined, headers: {}, modelsURL: '' })
  expect(endpointAddress(endpoint)).not.toContain('local://')
  const close = vi.fn()
  const info = await agent.probeClaudeAgent(undefined, fake({ account: { tokenSource: 'none', apiProvider: 'thirdParty' }, claude_code_version: 'v1',
    models: [{ value: 'alias', displayName: 'Friendly', resolvedModel: 'wire', supportsEffort: true, supportedEffortLevels: ['high'] }] }, close))
  expect(close).toHaveBeenCalledOnce()
  expect(info.version).toBe('v1')
  expect(describeModels(endpoint, info.models, { wire: { limit: { context: 123456 } } }, cfg)[0])
    .toMatchObject({ id: 'alias', label: 'Friendly', context: 123456, effort: { levels: ['high'] } })
})

it('reports missing login, supports manual fallback and cancels initialization', async () => {
  const start = fake({ account: { tokenSource: 'none', apiProvider: 'firstParty' }, models: [] })
  const probe = agent.probeClaudeAgent
  vi.spyOn(agent, 'probeClaudeAgent').mockImplementation(signal => probe(signal, start))
  const cfg = loadConfig()
  const local = { ...endpoint, modelsDev: [] }
  expect(await checkEndpoint(local, cfg)).toMatchObject({ ok: false, error: { kind: 'auth', message: expect.stringContaining('claude auth login') } })
  cfg.manualModels.local = ['explicit']
  expect((await listModels(local, cfg)).models[0]?.id).toBe('explicit')
  const abort = new AbortController()
  const close = vi.fn()
  const pending = probe(abort.signal, fake(new Promise(() => {}), close))
  abort.abort()
  await expect(pending).rejects.toMatchObject({ kind: 'aborted' })
  expect(close).toHaveBeenCalledOnce()
})

const frame = (event: unknown) => ({ type: 'stream_event', event })
const begin = frame({ type: 'message_start', message: { usage: { input_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4, output_tokens: 0 } } })
const stop = frame({ type: 'message_stop' })
const delta = (stop_reason: string) => frame({ type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 6 } })
const block = (index: number, content_block: unknown) => frame({ type: 'content_block_start', index, content_block })
const part = (index: number, delta: unknown) => frame({ type: 'content_block_delta', index, delta })

it('waits for message_stop and routes out-of-order results through a real MCP transport', async () => {
  const req = request()
  const close = vi.fn()
  const client = new Client({ name: 'fixture', version: '1' })
  let starts = 0
  let answered = false
  const chat = agent.createClaudeAgentClient(({ options }) => {
    starts++
    expect(options).toMatchObject({ tools: [], plugins: [], skills: [], settingSources: [], permissionMode: 'dontAsk', persistSession: false, settings: { disableAllHooks: true } })
    const instance = (options!.mcpServers!.hesperix as unknown as { instance: Server }).instance
    async function* frames() {
      const [a, b] = InMemoryTransport.createLinkedPair()
      await instance.connect(a)
      await client.connect(b)
      const tool = (await client.listTools()).tools[0]!
      const name = 'mcp__hesperix__' + tool.name
      expect(name.length).toBeLessThanOrEqual(64)
      expect(tool.description?.length).toBe(2048)
      yield begin
      yield block(0, { type: 'thinking' })
      yield part(0, { type: 'thinking_delta', thinking: 'think' })
      yield { type: 'assistant', message: { stop_reason: null } }
      for (const i of [1, 2]) {
        yield block(i, { type: 'tool_use', id: String(i), name, input: {} })
        yield part(i, { type: 'input_json_delta', partial_json: JSON.stringify({ i }) })
      }
      const results = Promise.all([2, 1].map(i => client.callTool({ name: tool.name, arguments: { i } }))).then(r => { answered = true; return r })
      yield delta('tool_use')
      yield stop
      expect(await results).toMatchObject([{ content: [{ text: 'two' }], isError: true }, { content: [{ text: 'one' }] }])
      yield begin
      yield block(0, { type: 'text' })
      yield part(0, { type: 'text_delta', text: 'done' })
      yield delta('end_turn')
      yield stop
    }
    return Object.assign(frames(), { close }) as unknown as Query
  })
  const events = await collect(chat.stream(req))
  const end = events.at(-1)!
  if (end.type !== 'done') throw new Error('Missing tool calls')
  expect(end.message.usage).toEqual({ input: 9, output: 6, cacheRead: 3, cacheWrite: 4 })
  expect(events.map(e => e.type)).toEqual(['usage', 'thinking', 'tool_start', 'tool_input', 'tool_start', 'tool_input', 'usage', 'done'])
  expect(end.message.blocks[2]).toMatchObject({ name: req.tools[0]!.name, input: { i: 2 } })
  expect(answered).toBe(false)
  expect(close).not.toHaveBeenCalled()
  req.messages.push(end.message, { role: 'user', blocks: [
    { type: 'tool_result', name: req.tools[0]!.name, id: '2', text: 'two', isError: true },
    { type: 'tool_result', name: req.tools[0]!.name, id: '1', text: 'one' },
  ] })
  expect((await collect(chat.stream(req))).at(-1)).toMatchObject({ message: { stop: 'end', blocks: [{ text: 'done' }] } })
  expect(starts).toBe(1)
  expect(close).toHaveBeenCalledOnce()
  await client.close()
})

it.each([['authentication_failed', 'auth'], ['rate_limit', 'rate_limit'], ['ENOENT', 'address'], ['ECONNRESET', 'network']])('maps %s', async (msg, kind) => {
  const chat = agent.createClaudeAgentClient(() => { throw new Error(msg) })
  await expect(collect(chat.stream(request()))).rejects.toMatchObject({ kind })
})

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = []
  for await (const event of stream) events.push(event)
  return events
}

it('restarts on steering, replays reminders and images without old thinking, and cancels a paused query', async () => {
  const close = vi.fn()
  const req = request()
  req.tools[0]!.name = 'read'
  const controller = new AbortController()
  req.signal = controller.signal
  let starts = 0
  const chat = agent.createClaudeAgentClient(({ prompt }) => {
    const n = ++starts
    async function* frames() {
      if (n === 2) {
        if (typeof prompt === 'string') throw new Error('missing image')
        const content = (await collect(prompt))[0]!.message.content
        expect(JSON.stringify(content)).toContain('reminder text')
        expect(JSON.stringify(content)).toContain('result c read error')
        expect(JSON.stringify(content)).not.toContain('old thinking')
        expect(content).toContainEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } })
      }
      yield begin
      yield block(0, { type: 'thinking', thinking: 'old thinking' })
      yield block(1, { type: 'tool_use', name: 'mcp__hesperix__read', id: 'c', input: {} })
      yield delta('tool_use')
      yield stop
    }
    return Object.assign(frames(), { close }) as unknown as Query
  })
  const end = (await collect(chat.stream(req))).at(-1)!
  if (end.type !== 'done') throw new Error('missing done')
  req.messages.push(end.message, { role: 'user', blocks: [
    { type: 'tool_result', id: 'c', name: 'read', text: 'denied', isError: true },
    { type: 'text', hidden: true, text: 'reminder text' },
    { type: 'image', mediaType: 'image/png', data: 'AA==' },
  ] }, userText('new direction'))
  await collect(chat.stream(req))
  expect(starts).toBe(2)
  expect(close).toHaveBeenCalledOnce()
  controller.abort()
  expect(close).toHaveBeenCalledTimes(2)
})
