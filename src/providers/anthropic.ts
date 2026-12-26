import Anthropic from '@anthropic-ai/sdk'
import type { AssistantMessage, Block, Message, StopReason, Usage } from '../core/types.ts'
import { type ChatClient, type ChatRequest, endpointKey, parseArgs, type StreamEvent } from './client.ts'
import { classifyError, ProviderError } from './errors.ts'
import type { Endpoint } from './registry.ts'

export function sdk(e: Endpoint): Anthropic {
  const bearer = e.adapter.auth === 'bearer'
  const key = e.apiKey ?? 'none'
  // Both credentials are set explicitly so the SDK never falls back to unrelated environment variables.
  return new Anthropic({ apiKey: bearer ? null : key, authToken: bearer ? key : null, baseURL: e.baseURL, maxRetries: 0, timeout: 20 * 60_000, defaultHeaders: e.headers })
}

const STOP: Record<string, StopReason> = {
  end_turn: 'end', stop_sequence: 'end', tool_use: 'tool_use', max_tokens: 'max_tokens', model_context_window_exceeded: 'max_tokens', refusal: 'refusal', pause_turn: 'pause',
}

function toParam(b: Block): Anthropic.ContentBlockParam | null {
  switch (b.type) {
    case 'text':
      return b.text ? { type: 'text', text: b.text } : null
    case 'image':
      return { type: 'image', source: { type: 'base64', media_type: b.mediaType as 'image/png', data: b.data } }
    case 'tool_call':
      return { type: 'tool_use', id: b.id, name: b.name, input: b.input }
    case 'tool_result':
      return { type: 'tool_result', tool_use_id: b.id, content: b.text || '(no output)', ...(b.isError ? { is_error: true } : {}) }
    case 'thinking':
      return null
  }
}

export function toAnthropicMessages(messages: Message[], key: string): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = []
  for (const m of messages) {
    // The payload that came from this endpoint goes back untouched: thinking blocks are signed.
    const own = m.role === 'assistant' && m.raw?.endpoint === key && Array.isArray(m.raw.content)
    const content = own ? (m.raw!.content as Anthropic.ContentBlockParam[]) : m.blocks.map(toParam).filter(b => b !== null)
    if (!content.length) continue
    const last = out.at(-1)
    if (last?.role === m.role && m.role === 'user') (last.content as Anthropic.ContentBlockParam[]).push(...content)
    else out.push({ role: m.role, content: [...content] })
  }
  return out
}

const MARK = { type: 'ephemeral' as const }
/**
 * Breakpoints: tools and system prompt (shared by sub-agents and new sessions),
 * the end of the previous request, and through the top-level field the end of
 * this one. The vendor looks back over 20 positions only, so without the middle
 * mark a step that adds more than that would find nothing.
 */
function marked(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const users = messages.filter(m => m.role === 'user')
  const last = (users.at(-2)?.content as Anthropic.ContentBlockParam[] | undefined)?.at(-1)
  if (last && last.type !== 'thinking' && last.type !== 'redacted_thinking') (last as Anthropic.TextBlockParam).cache_control = MARK
  return messages
}

export function buildAnthropicBody(req: ChatRequest): Anthropic.MessageCreateParamsStreaming {
  const { endpoint: e, model, effort } = req
  const a = e.adapter
  const max = req.maxTokens ?? Math.min(model.maxOutput ?? 8192, 64_000)
  const types = model.thinkingTypes
  const mode = types ? (types.includes('adaptive') ? 'adaptive' : types.includes('enabled') ? 'enabled' : 'omit') : (a.thinking ?? 'omit')
  let thinking: unknown
  const messages = toAnthropicMessages(req.messages, endpointKey(e))
  if (effort === 'off') thinking = { type: 'disabled' }
  else if (mode === 'adaptive') thinking = { type: 'adaptive', ...(a.thinkingDisplay ? { display: 'summarized' } : {}) }
  // A budget is mandatory only where the vendor itself declares the older "enabled" mode.
  else if (mode === 'enabled') thinking = types ? (max > 2048 ? { type: 'enabled', budget_tokens: Math.min(16_000, Math.floor(max / 2)) } : undefined) : { type: 'enabled' }
  return {
    model: model.id,
    max_tokens: max,
    stream: true,
    system: a.cacheControl ? [{ type: 'text', text: req.system, cache_control: MARK }] : req.system,
    messages: a.cacheControl ? marked(messages) : messages,
    ...(req.tools.length
      ? { tools: req.tools.map((t, i) => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Tool.InputSchema, ...(a.cacheControl && i === req.tools.length - 1 ? { cache_control: MARK } : {}), ...(a.eagerToolInput ? { eager_input_streaming: true } : {}) })) }
      : {}),
    ...(thinking ? { thinking: thinking as Anthropic.ThinkingConfigParam } : {}),
    ...(effort && effort !== 'off' ? { output_config: { effort: effort as 'high' } } : {}),
    ...(a.cacheControl ? { cache_control: MARK } : {}),
  }
}

function usageOf(u: { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }): Usage {
  const read = u.cache_read_input_tokens ?? undefined
  const write = u.cache_creation_input_tokens ?? 0
  // Zero is a figure, absent means the vendor does not say.
  return { input: (u.input_tokens ?? 0) + (read ?? 0) + write, output: u.output_tokens ?? 0, ...(read !== undefined ? { cacheRead: read } : {}), ...(write ? { cacheWrite: write } : {}) }
}

async function* stream(req: ChatRequest): AsyncIterable<StreamEvent> {
  const s = sdk(req.endpoint).messages.stream(buildAnthropicBody(req), { signal: req.signal ?? null })
  const args = new Map<number, { id: string; json: string }>()
  const thinkMs = new Map<number, { t0: number; ms: number }>()
  let done = false
  try {
    for await (const ev of s) {
      if (ev.type === 'message_start') yield { type: 'usage', usage: usageOf(ev.message.usage) }
      else if (ev.type === 'content_block_start') {
        const b = ev.content_block
        if (b.type === 'tool_use') {
          args.set(ev.index, { id: b.id, json: '' })
          yield { type: 'tool_start', id: b.id, name: b.name }
        } else if (b.type === 'thinking') {
          thinkMs.set(ev.index, { t0: Date.now(), ms: 0 })
          yield { type: 'thinking', delta: b.thinking ?? '' }
        } else if (b.type === 'text' && b.text) yield { type: 'text', delta: b.text }
      } else if (ev.type === 'content_block_delta') {
        const d = ev.delta
        if (d.type === 'text_delta') yield { type: 'text', delta: d.text }
        else if (d.type === 'thinking_delta') yield { type: 'thinking', delta: d.thinking }
        else if (d.type === 'input_json_delta') {
          const a = args.get(ev.index)
          if (a) {
            a.json += d.partial_json
            yield { type: 'tool_input', id: a.id, delta: d.partial_json }
          }
        }
      } else if (ev.type === 'content_block_stop') {
        const t = thinkMs.get(ev.index)
        if (t) t.ms = Date.now() - t.t0
      } else if (ev.type === 'message_delta') {
        const cur = s.currentMessage?.usage
        yield { type: 'usage', usage: usageOf({ ...cur, output_tokens: ev.usage.output_tokens }) }
      } else if (ev.type === 'message_stop') done = true
    }
    const final = await s.finalMessage()
    if (!done || !final.stop_reason) throw new ProviderError('interrupted', 'The stream ended before the message was complete')
    const blocks: Block[] = []
    final.content.forEach((b, i) => {
      if (b.type === 'text') blocks.push({ type: 'text', text: b.text })
      else if (b.type === 'thinking') blocks.push({ type: 'thinking', text: b.thinking, ms: thinkMs.get(i)?.ms ?? 0 })
      else if (b.type === 'tool_use') {
        const json = args.get(i)?.json ?? ''
        const parsed = json ? parseArgs(json) : { input: b.input as Record<string, unknown> }
        blocks.push({ type: 'tool_call', id: b.id, name: b.name, ...parsed })
      }
    })
    const message: AssistantMessage = {
      role: 'assistant', blocks, model: req.model.id, stop: STOP[final.stop_reason] ?? 'other', usage: usageOf(final.usage),
      raw: { endpoint: endpointKey(req.endpoint), model: req.model.id, content: final.content.map(b => (b.type === 'tool_use' && typeof b.input !== 'object' ? { ...b, input: {} } : b)) },
    }
    yield { type: 'done', message }
  } catch (err) {
    if (req.signal?.aborted) throw new ProviderError('aborted', 'aborted')
    throw classifyError(err)
  } finally {
    s.abort()
  }
}

export const anthropicClient: ChatClient = { stream }
