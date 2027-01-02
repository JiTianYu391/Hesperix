import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Server } from '@modelcontextprotocol/server'
import { toolCalls, type AssistantMessage, type Message, type ToolCallBlock, type ToolResultBlock, type Usage } from '../core/types.ts'
import { parseArgs, type ChatClient, type ChatRequest, type StreamEvent } from './client.ts'
import type { McpSdkServerConfigWithInstance, Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { childEnv } from '../tools/process.ts'
import { classifyError, ProviderError } from './errors.ts'

type Start = typeof import('@anthropic-ai/claude-agent-sdk').query
async function sdk(): Promise<Start> {
  try {
    return (await import('@anthropic-ai/claude-agent-sdk')).query
  } catch {
    throw new ProviderError('address', 'Cannot load @anthropic-ai/claude-agent-sdk. Reinstall Hesperix.')
  }
}

function options(abortController: AbortController, req?: ChatRequest): Options {
  const env = childEnv({
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', DISABLE_AUTO_COMPACT: '1',
    CLAUDE_CODE_ENABLE_AWAY_SUMMARY: '0', ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1',
    CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1', CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1',
    MAX_MCP_OUTPUT_TOKENS: '200000', CLAUDE_CODE_POLISHED_DEWDROP: 'drop', CLAUDE_CODE_ENTRYPOINT: 'hesperix',
    CLAUDE_AGENT_SDK_CLIENT_APP: 'hesperix',
  }, [])
  for (const key of ['CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_EFFORT_LEVEL', 'MCP_TOOL_TIMEOUT', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) delete env[key]
  if (req?.maxTokens) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(req.maxTokens)
  const effort = req?.effort
  return {
    env, abortController, cwd: req?.cwd, model: req?.model.id,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: 'You are running in the Hesperix Claude Agent harness. Follow Hesperix instructions and use only Hesperix tools.\n' + (req?.system ?? '') },
    settingSources: [], settings: { disableAllHooks: true }, tools: [], skills: [], plugins: [], strictMcpConfig: true,
    persistSession: false, permissionMode: 'dontAsk', allowedTools: ['mcp__hesperix__*'], verbatimPrompts: true, includePartialMessages: true,
    effort: effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh' || effort === 'max' ? effort : undefined,
    ...(effort === 'off' ? { thinking: { type: 'disabled' } } : {}),
  }
}

const login = () => new ProviderError('auth', 'Claude Agent: run claude auth login in a local terminal.')
function failure(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err
  const msg = String(err)
  if (/authenticat|not logged|sign in|login|invalid api key|401/i.test(msg)) return login()
  if (/billing_error/i.test(msg)) return new ProviderError('balance', 'Claude Agent billing error.')
  if (/rate.limit|429/i.test(msg)) return new ProviderError('rate_limit', 'Claude Agent rate limit reached.')
  if (/ENOENT|spawn|exited with code|executable/i.test(msg)) return new ProviderError('address', 'Cannot start Claude CLI. Check the installation and run claude auth login.')
  return classifyError(err)
}

export async function probeClaudeAgent(signal?: AbortSignal, start?: Start) {
  const query = start ?? await sdk()
  const controller = new AbortController()
  const timeout = AbortSignal.timeout(20_000)
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
  let finishInput: () => void = () => {}
  const prompt = new ReadableStream<SDKUserMessage>({ start(c) { finishInput = () => c.close() } })
  let q: Query | undefined
  const cancelled = Promise.withResolvers<never>()
  const abort = () => {
    cancelled.reject(new ProviderError(signal?.aborted ? 'aborted' : 'network', signal?.aborted ? 'aborted' : 'Claude CLI initialization timed out'))
    controller.abort()
  }
  stop.addEventListener('abort', abort)
  try {
    stop.throwIfAborted()
    q = query({ prompt, options: options(controller) })
    const info = await Promise.race([q.initializationResult(), cancelled.promise])
    const { models, account } = info
    const version = info.claude_code_version ?? ('version' in info ? info.version : undefined)
    if (account?.tokenSource === 'none' && !account.apiKeySource && (!account.apiProvider || account.apiProvider === 'firstParty')) throw login()
    return { version, models: models.map(m => ({
      id: m.value, display_name: m.displayName, resolvedModel: m.resolvedModel, supportsEffort: m.supportsEffort,
      ...(m.supportsEffort !== false && m.supportedEffortLevels ? { effort: { supported_levels: m.supportedEffortLevels } } : {}),
    })) }
  } catch (err) {
    throw failure(err)
  } finally {
    stop.removeEventListener('abort', abort)
    q?.close()
    controller.abort()
    if (prompt.locked) finishInput()
    else void prompt.cancel().catch(() => {})
  }
}

function transcript(messages: Message[]) {
  const content: Exclude<Extract<SDKUserMessage['message'], { role: 'user' }>['content'], string> = []
  let text = ''
  for (const m of messages) {
    text += '\n[' + (m.role === 'user' ? m.origin ?? 'user' : 'assistant') + ']\n'
    for (const b of m.blocks) {
      if (b.type === 'text') text += b.text + '\n'
      if (b.type === 'tool_call') text += '[call ' + b.id + ' ' + b.name + '] ' + (b.invalid ?? JSON.stringify(b.input)) + '\n'
      if (b.type === 'tool_result') text += '[result ' + b.id + ' ' + b.name + (b.isError ? ' error' : '') + '] ' + b.text + '\n'
      if (b.type === 'image') {
        if (text) content.push({ type: 'text', text })
        text = ''
        content.push({ type: 'image', source: { type: 'base64', media_type: b.mediaType as 'image/png', data: b.data } })
      }
    }
  }
  if (!content.length) return text.trim()
  if (text) content.push({ type: 'text', text })
  return (async function* (): AsyncGenerator<SDKUserMessage> {
    yield { type: 'user', parent_tool_use_id: null, message: { role: 'user', content } }
  })()
}

const prefix = 'mcp__hesperix__'
const hash = (s: string) => createHash('sha256').update(s).digest('hex')

// MCP requests can arrive before message_stop or after the agent has already
// returned results. Pair them by name and arguments, FIFO for identical calls.
function bridge(req: ChatRequest) {
  const instance = new Server({ name: 'hesperix', version: '1.0.0' }, { capabilities: { tools: {} } })
  const names = new Map<string, string>()
  const tools = req.tools.map(t => {
    const clean = t.name.replace(/[^a-zA-Z0-9_-]/g, '_')
    const limit = 64 - prefix.length
    let name = clean
    for (let i = 0; !name || name.length > limit || names.has(name); i++)
      name = clean.slice(0, limit - 13) + '_' + hash(t.name + i).slice(0, 12)
    names.set(name, t.name)
    return { name, annotations: t.annotations ?? { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, description: t.description.slice(0, 2048), inputSchema: { ...t.schema, type: 'object' as const }, _meta: { 'anthropic/alwaysLoad': true } }
  })
  instance.setRequestHandler('tools/list', () => ({ tools }))
  const pending: { name: string; input: unknown; resolve: (r: ToolResultBlock) => void }[] = []
  const ready: { call: ToolCallBlock; result: ToolResultBlock }[] = []
  function match() {
    for (const p of [...pending]) {
      const i = ready.findIndex(r => r.call.name === p.name && isDeepStrictEqual(r.call.input, p.input))
      if (i < 0) continue
      pending.splice(pending.indexOf(p), 1)
      p.resolve(ready.splice(i, 1)[0]!.result)
    }
  }
  instance.setRequestHandler('tools/call', async ({ params }) => {
    const name = names.get(params.name)
    if (!name) throw new Error('Unknown Hesperix tool')
    const result = await new Promise<ToolResultBlock>(resolve => {
      pending.push({ name, input: params.arguments ?? {}, resolve })
      match()
    })
    return { content: [{ type: 'text', text: result.text }], isError: !!result.isError }
  })
  return {
    instance, names,
    deliver(calls: ToolCallBlock[], results: ToolResultBlock[]) {
      for (const call of calls) ready.push({ call, result: results.find(r => r.id === call.id)! })
      match()
    },
    close() {
      for (const p of pending.splice(0)) p.resolve({ type: 'tool_result', name: p.name, id: '', text: 'Cancelled', isError: true })
      void instance.close().catch(() => {})
    },
  }
}

function fingerprint(req: ChatRequest, messages: Message[]) {
  return hash(JSON.stringify([req.endpoint.id, req.model.id, req.cwd, req.system, req.tools, req.effort, req.maxTokens, messages]))
}

function open(req: ChatRequest, query: Start) {
  const mcp = bridge(req)
  const controller = new AbortController()
  const opts = options(controller, req)
  opts.mcpServers = { hesperix: { type: 'sdk', name: 'hesperix', instance: mcp.instance as unknown as McpSdkServerConfigWithInstance['instance'] } }
  let q: Query
  try {
    q = query({ prompt: transcript(req.messages), options: opts })
  } catch (err) {
    mcp.close()
    throw err
  }
  const iterator = q[Symbol.asyncIterator]()
  let timer: NodeJS.Timeout | undefined
  let signal: AbortSignal | undefined
  let closed = false
  function close() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', close)
    if (req.conversationId) paused.delete(req.conversationId)
    controller.abort()
    q.close()
    mcp.close()
  }
  return {
    iterator, mcp, close,
    attach(next?: AbortSignal) {
      clearTimeout(timer)
      signal?.removeEventListener('abort', close)
      signal = next
      signal?.addEventListener('abort', close, { once: true })
    },
    pause() { timer = setTimeout(close, 5 * 60_000).unref() },
  }
}

type Session = ReturnType<typeof open>
const paused = new Map<string, { session: Session; calls: ToolCallBlock[]; history: string }>()
process.once('exit', () => { for (const p of paused.values()) p.session.close() })

function resume(req: ChatRequest): Session | undefined {
  const old = req.conversationId && paused.get(req.conversationId)
  if (!old) return
  paused.delete(req.conversationId!)
  const last = req.messages.at(-1)
  const results = last?.blocks.filter(b => b.type === 'tool_result') ?? []
  if (last?.role !== 'user' || results.length !== last.blocks.length || results.length !== old.calls.length ||
    !old.calls.every(c => results.some(r => r.id === c.id)) || old.history !== fingerprint(req, req.messages.slice(0, -1))) {
    old.session.close()
    return
  }
  old.session.mcp.deliver(old.calls, results)
  return old.session
}

const stops: Record<string, AssistantMessage['stop']> = {
  end_turn: 'end', stop_sequence: 'end', pause_turn: 'pause', pause: 'pause', refusal: 'refusal', max_tokens: 'max_tokens', tool_use: 'tool_use',
}

export function createClaudeAgentClient(start?: Start): ChatClient {
  async function* stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
    let session: Session | undefined
    let keep = false
    try {
      const query = start ?? await sdk()
      req.signal?.throwIfAborted()
      session = resume(req) ?? open(req, query)
      session.attach(req.signal)
      const message: AssistantMessage = { role: 'assistant', blocks: [], model: req.model.id }
      const args = new Map<number, string>()
      let usage: Usage | undefined
      // Do not use for-await: leaving that loop would return() the paused query.
      while (true) {
        const { value: frame, done } = await session.iterator.next()
        req.signal?.throwIfAborted()
        if (done) break
        if (frame.type === 'assistant' && frame.error) throw new Error(frame.error + ' ' + frame.message.content.flatMap(b => b.type === 'text' ? [b.text] : []).join(' '))
        if (frame.type === 'result') {
          if (frame.is_error) throw new Error(frame.subtype === 'success' ? frame.result : frame.errors.join(' '))
          break
        }
        if (frame.type !== 'stream_event' || frame.parent_tool_use_id) continue
        const ev = frame.event
        if (ev.type === 'message_start' || ev.type === 'message_delta') {
          const u = ev.type === 'message_start' ? ev.message.usage : ev.usage
          const cacheRead = u.cache_read_input_tokens ?? usage?.cacheRead ?? 0
          const cacheWrite = u.cache_creation_input_tokens ?? usage?.cacheWrite ?? 0
          const input = u.input_tokens ?? (usage ? usage.input - (usage.cacheRead ?? 0) - (usage.cacheWrite ?? 0) : 0)
          usage = { input: input + cacheRead + cacheWrite, output: u.output_tokens, cacheRead, cacheWrite }
          yield { type: 'usage', usage }
          if (ev.type === 'message_delta' && ev.delta.stop_reason) message.stop = stops[ev.delta.stop_reason] ?? 'other'
        } else if (ev.type === 'content_block_start') {
          const b = ev.content_block
          if (b.type === 'tool_use') {
            const name = b.name.startsWith(prefix) && session.mcp.names.get(b.name.slice(prefix.length))
            if (!name) throw new ProviderError('bad_request', 'Claude requested an unknown tool')
            message.blocks[ev.index] = { type: 'tool_call', name, id: b.id, input: b.input as Record<string, unknown> }
            yield { type: 'tool_start', id: b.id, name }
          } else if (b.type === 'thinking' || b.type === 'text') {
            const text = b.type === 'thinking' ? b.thinking : b.text
            message.blocks[ev.index] = { type: b.type, text: text ?? '' }
            if (text) yield { type: b.type, delta: text }
          }
        } else if (ev.type === 'content_block_delta') {
          const b = message.blocks[ev.index]
          const d = ev.delta
          if (b?.type === 'tool_call' && d.type === 'input_json_delta') {
            args.set(ev.index, (args.get(ev.index) ?? '') + d.partial_json)
            yield { type: 'tool_input', id: b.id, delta: d.partial_json }
          } else if (b?.type === 'text' && d.type === 'text_delta') {
            b.text += d.text
            yield { type: 'text', delta: d.text }
          } else if (b?.type === 'thinking' && d.type === 'thinking_delta') {
            b.text += d.thinking
            yield { type: 'thinking', delta: d.thinking }
          }
        } else if (ev.type === 'message_stop') {
          for (const [i, json] of args) Object.assign(message.blocks[i]!, parseArgs(json))
          message.blocks = message.blocks.filter(Boolean)
          message.usage = usage
          const calls = toolCalls(message)
          message.stop ??= calls.length ? 'tool_use' : 'end'
          if (calls.length && req.conversationId && message.stop === 'tool_use' && !calls.some(c => c.invalid)) {
            paused.set(req.conversationId, { session, calls, history: fingerprint(req, [...req.messages, message]) })
            session.pause()
            keep = true
          }
          yield { type: 'done', message }
          return
        }
      }
      throw new ProviderError('interrupted', 'Claude Agent stopped before message_stop')
    } catch (err) {
      if (req.signal?.aborted) throw new ProviderError('aborted', 'aborted')
      throw failure(err)
    } finally {
      if (!keep) session?.close()
    }
  }
  return { stream }
}

export const claudeAgentClient = createClaudeAgentClient()
