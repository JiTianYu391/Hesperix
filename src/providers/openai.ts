import OpenAI from 'openai'
import type { AssistantMessage, Block, Message, StopReason, Usage } from '../core/types.ts'
import { type ChatClient, type ChatRequest, endpointKey, parseArgs, type StreamEvent } from './client.ts'
import { classifyError, ProviderError } from './errors.ts'
import type { AdapterConfig } from './schema.ts'
import type { Endpoint } from './registry.ts'

export const openaiSdk = (e: Endpoint): OpenAI =>
  new OpenAI({ apiKey: e.apiKey ?? 'none', baseURL: e.baseURL, maxRetries: 0, timeout: 20 * 60_000, organization: null, project: null, defaultHeaders: e.headers })

type Param = Record<string, unknown>
interface OwnRaw {
  reasoning?: string
  details?: unknown[]
  /** Preserve whitespace and escapes when the wire JSON differs from JSON.stringify. */
  arguments?: { id: string; json: string }[]
}

export function toOpenAIMessages(system: string, messages: Message[], a: AdapterConfig, key: string): Param[] {
  const out: Param[] = [{ role: 'system', content: system }]
  for (const m of messages) {
    if (m.role === 'assistant') {
      const text = m.blocks.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('')
      const raw = m.raw?.endpoint === key ? (m.raw.content as OwnRaw) : undefined
      const calls = m.blocks.flatMap(b => {
        if (b.type !== 'tool_call') return []
        const saved = raw?.arguments?.find(a => a.id === b.id)?.json
        const canonical = JSON.stringify(b.input)
        const parsed = saved ? parseArgs(saved) : undefined
        const args = parsed && !parsed.invalid && JSON.stringify(parsed.input) === canonical ? saved : canonical
        return [{ id: b.id, type: 'function', function: { name: b.name, arguments: args } }]
      })
      if (!text && !calls.length) continue
      const msg: Param = { role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) }
      const field = a.replayReasoning
      if (field) {
        const thinking = raw?.reasoning ?? m.blocks.flatMap(b => (b.type === 'thinking' ? [b.text] : [])).join('\n')
        if (field === 'reasoning_details') {
          if (raw?.details?.length) msg.reasoning_details = raw.details
        } else if (thinking) msg[field] = thinking
      }
      out.push(msg)
      continue
    }
    const parts: Param[] = []
    for (const b of m.blocks) {
      if (b.type === 'tool_result') out.push({ role: 'tool', tool_call_id: b.id, content: (b.isError ? `Error: ${b.text}` : b.text) || '(no output)' })
      else if (b.type === 'text' && b.text) parts.push({ type: 'text', text: b.text })
      else if (b.type === 'image') parts.push({ type: 'image_url', image_url: { url: `data:${b.mediaType};base64,${b.data}` } })
    }
    if (parts.length) out.push({ role: 'user', content: parts.every(p => p.type === 'text') ? parts.map(p => p.text).join('\n\n') : parts })
  }
  return out
}

/** Block-level breakpoints: the system prompt and the ends of the previous and of this request. */
function mark(messages: Param[]): void {
  const own = messages.filter((m, i) => m.role === 'user' || (m.role === 'tool' && messages[i + 1]?.role !== 'tool'))
  for (const m of [messages[0], ...own.slice(-2)]) {
    if (!m) continue
    const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content as Param[])
    m.content = parts.map((p, i) => (i === parts.length - 1 ? { ...p, cache_control: { type: 'ephemeral' } } : p))
  }
}

export function buildOpenAIBody(req: ChatRequest): Param {
  const { endpoint: e, model, effort } = req
  const a = e.adapter
  const max = req.maxTokens ?? (model.maxOutput ? Math.min(model.maxOutput, 64_000) : undefined)
  const body: Param = {
    model: model.id,
    messages: toOpenAIMessages(req.system, req.messages, a, endpointKey(e)),
    stream: true,
    ...(a.streamUsage === false ? {} : { stream_options: { include_usage: true } }),
    ...(req.tools.length ? { tools: req.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } })) } : {}),
    ...(max ? { [a.maxTokensParam ?? 'max_tokens']: max } : {}),
  }
  if (req.cacheKey && a.cacheKey?.body) body[a.cacheKey.body] = req.cacheKey
  // Only models with a price for writing have a cache that needs marks.
  if (a.cacheControl && model.price?.cacheWrite) mark(body.messages as Param[])
  if (effort === 'off') Object.assign(body, a.disableThinking ?? {})
  else if (effort && a.effortParam === 'reasoning.effort') body.reasoning = { effort }
  else if (effort && a.effortParam) body.reasoning_effort = effort
  return body
}

/** Moves `<think>…</think>` that some local servers leave in the text into the thinking channel. */
export class ThinkTags {
  private mode: 'start' | 'think' | 'text' = 'start'
  private hold = ''
  push(s: string): { text: string; thinking: string } {
    let text = ''
    let thinking = ''
    this.hold += s
    for (;;) {
      if (this.mode === 'start') {
        const t = this.hold.trimStart()
        if ('<think>'.startsWith(t) && t.length < 7) break
        if (t.startsWith('<think>')) {
          this.hold = t.slice(7)
          this.mode = 'think'
        } else this.mode = 'text'
      } else if (this.mode === 'think') {
        const end = this.hold.indexOf('</think>')
        if (end >= 0) {
          thinking += this.hold.slice(0, end)
          this.hold = this.hold.slice(end + 8).trimStart()
          this.mode = 'text'
          continue
        }
        const keep = [7, 6, 5, 4, 3, 2, 1].find(n => this.hold.endsWith('</think>'.slice(0, n))) ?? 0
        thinking += this.hold.slice(0, this.hold.length - keep)
        this.hold = this.hold.slice(this.hold.length - keep)
        break
      } else {
        text += this.hold
        this.hold = ''
        break
      }
    }
    return { text, thinking }
  }
  end(): string {
    const h = this.hold
    this.hold = ''
    return this.mode === 'think' ? '' : h
  }
}

const STOP: Record<string, StopReason> = { stop: 'end', tool_calls: 'tool_use', function_call: 'tool_use', length: 'max_tokens', content_filter: 'refusal' }

function usageOf(u: Param, a: AdapterConfig): Usage {
  const d = u.prompt_tokens_details as Param | undefined
  const read = [...(a.cacheReadFields ?? []).map(f => u[f]), d?.cached_tokens, u.cached_tokens].find((x): x is number => typeof x === 'number')
  const write = [d?.cache_write_tokens, d?.cache_creation_input_tokens].find((x): x is number => typeof x === 'number')
  // Zero is a figure, absent means the vendor does not say.
  return { input: Number(u.prompt_tokens ?? 0), output: Number(u.completion_tokens ?? 0), ...(read !== undefined ? { cacheRead: read } : {}), ...(write ? { cacheWrite: write } : {}) }
}

interface Delta {
  content?: string | null | { type: string; text?: string; thinking?: string | { text?: string }[] }[]
  tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[]
  reasoning_details?: unknown[]
  refusal?: string | null
  [k: string]: unknown
}

async function* stream(req: ChatRequest): AsyncIterable<StreamEvent> {
  const a = req.endpoint.adapter
  const fields = a.reasoningFields ?? ['reasoning_content', 'reasoning']
  const tags = new ThinkTags()
  let text = ''
  let thinking = ''
  let started = 0
  let thinkMs = 0
  let finish: string | undefined
  let usage: Usage | undefined
  const details: unknown[] = []
  const calls: { key: number | string; id: string; name: string; json: string }[] = []
  const think = (d: string): StreamEvent => {
    started ||= Date.now()
    thinking += d
    thinkMs = Date.now() - started
    return { type: 'thinking', delta: d }
  }
  try {
    const s = await openaiSdk(req.endpoint).chat.completions.create(buildOpenAIBody(req) as unknown as OpenAI.ChatCompletionCreateParamsStreaming, { signal: req.signal ?? null, ...(req.cacheKey && a.cacheKey?.header ? { headers: { [a.cacheKey.header]: req.cacheKey } } : {}) })
    for await (const chunk of s) {
      const err = (chunk as unknown as { error?: unknown }).error
      if (err) throw Object.assign(new Error('stream error'), { error: err })
      if (chunk.usage) {
        usage = usageOf(chunk.usage as unknown as Param, a)
        yield { type: 'usage', usage }
      }
      const c = chunk.choices?.[0]
      if (!c) continue
      const d = (c.delta ?? {}) as Delta
      for (const f of fields) {
        const v = d[f]
        if (typeof v === 'string' && v) {
          yield think(v)
          break
        }
      }
      if (Array.isArray(d.reasoning_details)) mergeDetails(details, d.reasoning_details)
      const parts = Array.isArray(d.content) ? d.content : d.content ? [{ type: 'text', text: d.content }] : []
      for (const p of parts) {
        if (p.type === 'thinking') {
          const t = Array.isArray(p.thinking) ? p.thinking.map(x => x.text ?? '').join('') : (p.thinking ?? '')
          if (t) yield think(t)
        } else if (p.text) {
          const r = tags.push(p.text)
          if (r.thinking) yield think(r.thinking)
          if (r.text) {
            text += r.text
            yield { type: 'text', delta: r.text }
          }
        }
      }
      for (const t of d.tool_calls ?? []) {
        const key = t.index ?? t.id ?? calls[0]?.key ?? 0
        let call = calls.find(x => x.key === key)
        // Some servers reuse index 0 for every call and only change the id.
        if (call && t.id && call.id !== t.id && t.function?.name) call = undefined
        if (!call) {
          call = { key, id: t.id || `call_${Date.now().toString(36)}_${calls.length}`, name: t.function?.name ?? '', json: '' }
          calls.unshift(call)
          yield { type: 'tool_start', id: call.id, name: call.name }
        }
        if (t.function?.arguments) {
          call.json += t.function.arguments
          yield { type: 'tool_input', id: call.id, delta: t.function.arguments }
        }
      }
      if (c.finish_reason) finish = c.finish_reason
    }
    const rest = tags.end()
    if (rest) {
      text += rest
      yield { type: 'text', delta: rest }
    }
    if (!finish || finish === 'insufficient_system_resource' || finish === 'error') throw new ProviderError('interrupted', 'The stream ended before the message was complete')
    calls.reverse()
    const blocks: Block[] = []
    if (thinking) blocks.push({ type: 'thinking', text: thinking, ms: thinkMs })
    if (text) blocks.push({ type: 'text', text })
    const raw: OwnRaw = { ...(thinking ? { reasoning: thinking } : {}), ...(details.length ? { details } : {}) }
    for (const c of calls) {
      const parsed = parseArgs(c.json)
      blocks.push({ type: 'tool_call', id: c.id, name: c.name, ...parsed })
      if (!parsed.invalid && c.json.trim() && c.json !== JSON.stringify(parsed.input))
        (raw.arguments ??= []).push({ id: c.id, json: c.json })
    }
    const message: AssistantMessage = {
      role: 'assistant', blocks, model: req.model.id, stop: calls.length && finish !== 'length' ? 'tool_use' : (STOP[finish] ?? 'other'), ...(usage ? { usage } : {}),
      raw: { endpoint: endpointKey(req.endpoint), model: req.model.id, content: raw },
    }
    yield { type: 'done', message }
  } catch (err) {
    if (req.signal?.aborted) throw new ProviderError('aborted', 'aborted')
    throw classifyError(err)
  }
}

/** Joins streamed fragments of the same reasoning detail so they can be replayed as whole blocks. */
function mergeDetails(all: unknown[], incoming: unknown[]): void {
  for (const d of incoming as Param[]) {
    const prev = all.findLast(x => (x as Param).index === d.index && (x as Param).type === d.type) as Param | undefined
    if (!prev || d.index === undefined) {
      all.push({ ...d })
      continue
    }
    for (const [k, v] of Object.entries(d)) prev[k] = typeof v === 'string' && (k === 'text' || k === 'summary' || k === 'data') ? `${(prev[k] as string) ?? ''}${v}` : (v ?? prev[k])
  }
}

export const openaiClient: ChatClient = { stream }
