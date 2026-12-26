import http from 'node:http'
import type { AddressInfo } from 'node:net'

/** One scripted model reply. */
export interface Reply {
  thinking?: string
  text?: string
  calls?: { name: string; input: unknown; raw?: string }[]
  usage?: { input: number; output: number; cached?: number; hit?: number }
  /** HTTP error instead of a reply. */
  status?: number
  body?: string
  headers?: Record<string, string>
  /** Drops the connection after the content. */
  cut?: boolean
  /** Sends headers and then nothing. */
  hang?: boolean
  /** Pause between chunks. */
  delayMs?: number
  stop?: string
}
export interface SeenRequest {
  path: string
  headers: http.IncomingHttpHeaders
  body: Record<string, any>
  protocol: 'openai' | 'anthropic'
}
export type Script = Reply[] | ((req: SeenRequest, n: number) => Reply | Promise<Reply>)

export interface FakeProvider {
  url: string
  requests: SeenRequest[]
  modelRequests: { url: string; headers: http.IncomingHttpHeaders }[]
  models: unknown[]
  modelsStatus: number
  script: Script
  close(): Promise<void>
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const chunks = (s: string, n = 7): string[] => s.match(new RegExp(`[\\s\\S]{1,${n}}`, 'gu')) ?? []

/** Speaks both wire protocols: POST /v1/messages and POST …/chat/completions, plus the model lists. */
export async function startFake(script: Script = [], models: unknown[] = [{ id: 'fake-large', context_length: 200_000 }]): Promise<FakeProvider> {
  const f: FakeProvider = { url: '', requests: [], modelRequests: [], models, modelsStatus: 200, script, close: async () => {} }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x')
    if (req.method === 'GET' && url.pathname.endsWith('/models')) {
      f.modelRequests.push({ url: req.url!, headers: req.headers })
      res.writeHead(f.modelsStatus, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(f.modelsStatus === 200 ? { object: 'list', data: f.models } : { error: { message: 'nope' } }))
    }
    let raw = ''
    for await (const c of req) raw += c
    const protocol = url.pathname.endsWith('/messages') ? 'anthropic' : 'openai'
    if (req.method !== 'POST' || !(protocol === 'anthropic' || url.pathname.endsWith('/chat/completions'))) {
      res.writeHead(404).end('{}')
      return
    }
    const seen: SeenRequest = { path: url.pathname, headers: req.headers, body: JSON.parse(raw), protocol }
    f.requests.push(seen)
    const n = f.requests.length - 1
    const r: Reply = typeof f.script === 'function' ? await f.script(seen, n) : (f.script[n] ?? { text: 'done' })
    if (r.status) {
      res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers })
      return res.end(r.body ?? JSON.stringify({ error: { type: 'error', message: `status ${r.status}` } }))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.flushHeaders()
    if (r.hang) return
    const events = protocol === 'anthropic' ? anthropicEvents(r, seen, n) : openaiEvents(r, seen, n)
    for (const e of events) {
      if (res.destroyed) return
      res.write(e)
      if (r.delayMs) await sleep(r.delayMs)
    }
    if (r.cut) return void res.socket?.destroy()
    res.end()
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  f.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  f.close = () =>
    new Promise(r => {
      server.closeAllConnections()
      server.close(() => r())
    })
  return f
}

function anthropicEvents(r: Reply, req: SeenRequest, n: number): string[] {
  const out: string[] = []
  const ev = (type: string, data: object) => out.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  const usage: NonNullable<Reply['usage']> = r.usage ?? { input: 100, output: 20 }
  ev('message_start', { message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: req.body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.input, output_tokens: 1 } } })
  let i = 0
  const block = (start: object, deltas: object[]) => {
    ev('content_block_start', { index: i, content_block: start })
    for (const d of deltas) ev('content_block_delta', { index: i, delta: d })
    ev('content_block_stop', { index: i++ })
  }
  if (r.thinking) block({ type: 'thinking', thinking: '', signature: '' }, [...chunks(r.thinking).map(t => ({ type: 'thinking_delta', thinking: t })), { type: 'signature_delta', signature: `sig-${n}` }])
  if (r.text) block({ type: 'text', text: '' }, chunks(r.text).map(t => ({ type: 'text_delta', text: t })))
  r.calls?.forEach((c, k) => block({ type: 'tool_use', id: `toolu_${n}_${k}`, name: c.name, input: {} }, chunks(c.raw ?? JSON.stringify(c.input)).map(t => ({ type: 'input_json_delta', partial_json: t }))))
  if (r.cut) return out
  ev('message_delta', { delta: { stop_reason: r.stop ?? (r.calls?.length ? 'tool_use' : 'end_turn'), stop_sequence: null }, usage: { output_tokens: usage.output } })
  ev('message_stop', {})
  return out
}

function openaiEvents(r: Reply, req: SeenRequest, n: number): string[] {
  const out: string[] = []
  const usage: NonNullable<Reply['usage']> = r.usage ?? { input: 100, output: 20 }
  const ev = (delta: object, finish: string | null = null) => out.push(`data: ${JSON.stringify({ id: `c${n}`, object: 'chat.completion.chunk', created: 0, model: req.body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
  ev({ role: 'assistant', content: '' })
  for (const t of chunks(r.thinking ?? '')) ev({ reasoning_content: t })
  for (const t of chunks(r.text ?? '')) ev({ content: t })
  r.calls?.forEach((c, k) => {
    ev({ tool_calls: [{ index: k, id: `call_${n}_${k}`, type: 'function', function: { name: c.name, arguments: '' } }] })
    for (const t of chunks(c.raw ?? JSON.stringify(c.input))) ev({ tool_calls: [{ index: k, function: { arguments: t } }] })
  })
  if (r.cut) return out
  ev({}, r.stop ?? (r.calls?.length ? 'tool_calls' : 'stop'))
  out.push(`data: ${JSON.stringify({ id: `c${n}`, object: 'chat.completion.chunk', created: 0, model: req.body.model, choices: [], usage: { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output, ...(usage.hit === undefined ? {} : { prompt_cache_hit_tokens: usage.hit }), ...(usage.cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: usage.cached } }) } })}\n\n`)
  out.push('data: [DONE]\n\n')
  return out
}
