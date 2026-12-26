import type { ResponseCreateParamsStreaming, ResponseInput, ResponseInputContent } from 'openai/resources/responses/responses'
import type { Block, Usage } from '../core/types.ts'
import { type ChatClient, type ChatRequest, endpointKey, parseArgs, type StreamEvent } from './client.ts'
import { classifyError, ProviderError } from './errors.ts'
import { openaiSdk } from './openai.ts'

export function responsesBody(req: ChatRequest): ResponseCreateParamsStreaming {
  const input: ResponseInput = []
  for (const m of req.messages) {
    if (m.role === 'assistant') {
      if (m.raw?.endpoint === endpointKey(req.endpoint) && m.raw.model === req.model.id && Array.isArray(m.raw.content)) {
        input.push(...m.raw.content)
        continue
      }
      for (const b of m.blocks) {
        if (b.type === 'text' && b.text) input.push({ role: 'assistant', content: b.text })
        if (b.type === 'tool_call') input.push({ type: 'function_call', call_id: b.id, name: b.name, arguments: JSON.stringify(b.input) })
      }
      continue
    }
    const content: ResponseInputContent[] = []
    for (const b of m.blocks) {
      if (b.type === 'tool_result') input.push({ type: 'function_call_output', call_id: b.id, output: (b.isError ? 'Error: ' : '') + (b.text || '(no output)') })
      if (b.type === 'text' && b.text) content.push({ type: 'input_text', text: b.text })
      if (b.type === 'image') content.push({ type: 'input_image', detail: 'auto', image_url: 'data:' + b.mediaType + ';base64,' + b.data })
    }
    if (content.length) input.push({ role: 'user', content })
  }
  const effort = req.effort === 'off' ? 'none' : req.effort
  const max = req.maxTokens ?? (req.model.maxOutput && Math.min(req.model.maxOutput, 64000))
  return {
    model: req.model.id, instructions: req.system, input, stream: true, store: false,
    include: ['reasoning.encrypted_content'],
    tools: req.tools.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.schema, strict: false })),
    ...(effort ? { reasoning: { effort: effort as NonNullable<ResponseCreateParamsStreaming['reasoning']>['effort'] } } : {}),
    ...(max ? { max_output_tokens: max } : {}),
    ...(req.cacheKey ? { prompt_cache_key: req.cacheKey } : {}),
  }
}

async function* stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
  try {
    let e = req.endpoint
    if (e.chatgpt) {
      const { resource, accessToken } = await import('./chatgpt.ts')
      e = { ...e, baseURL: resource, headers: {}, apiKey: await accessToken(e.id) }
    }
    const events = await openaiSdk(e).responses.create(responsesBody(req), { signal: req.signal ?? null, fetchOptions: { redirect: 'error' } })
    const calls = new Map<number, string>()
    for await (const ev of events) {
      switch (ev.type) {
        case 'response.output_text.delta':
        case 'response.refusal.delta':
          yield { type: 'text', delta: ev.delta }
          break
        case 'response.reasoning_summary_text.delta':
          yield { type: 'thinking', delta: ev.delta }
          break
        case 'response.output_item.added':
          if (ev.item.type === 'function_call') {
            calls.set(ev.output_index, ev.item.call_id)
            yield { type: 'tool_start', id: ev.item.call_id, name: ev.item.name }
          }
          break
        case 'response.function_call_arguments.delta': {
          const id = calls.get(ev.output_index)
          if (id) yield { type: 'tool_input', id, delta: ev.delta }
          break
        }
        case 'error': throw new Error([ev.code, ev.message].filter(Boolean).join(' · '))
        case 'response.failed': throw new Error([ev.response.error?.code, ev.response.error?.message ?? 'Responses API failed'].filter(Boolean).join(' · '))
        case 'response.incomplete':
        case 'response.completed': {
          const { output, usage: u } = ev.response
          const incomplete = ev.type === 'response.incomplete'
          const blocks: Block[] = []
          let refusal = ev.response.incomplete_details?.reason === 'content_filter'
          for (const item of output) {
            if (item.type === 'reasoning') for (const s of item.summary) blocks.push({ type: 'thinking', text: s.text })
            if (item.type === 'message') for (const part of item.content) {
              if (part.type === 'refusal') refusal = true
              blocks.push({ type: 'text', text: part.type === 'refusal' ? part.refusal : part.text })
            }
            if (!incomplete && item.type === 'function_call') blocks.push({ type: 'tool_call', id: item.call_id, name: item.name, ...parseArgs(item.arguments) })
          }
          const cached = u?.input_tokens_details?.cached_tokens
          const usage: Usage | undefined = u && { input: u.input_tokens, output: u.output_tokens, ...(cached === undefined ? {} : { cacheRead: cached }) }
          if (usage) yield { type: 'usage', usage }
          // Stateless replay preserves exact tool JSON, assistant phase and encrypted reasoning.
          const raw = { endpoint: endpointKey(e), model: req.model.id, content: output }
          yield { type: 'done', message: { role: 'assistant', blocks, model: req.model.id,
            stop: refusal ? 'refusal' : incomplete ? 'max_tokens' : blocks.some(b => b.type === 'tool_call') ? 'tool_use' : 'end',
            ...(usage ? { usage } : {}), ...(incomplete ? {} : { raw }) } }
          return
        }
      }
    }
    throw new ProviderError('interrupted', 'Responses stream ended without a terminal event')
  } catch (err) {
    if (req.signal?.aborted) throw new ProviderError('aborted', 'aborted')
    const error = classifyError(err)
    if (req.endpoint.chatgpt && error.kind === 'auth') throw new ProviderError('auth', 'ChatGPT: ' + error.message, error.status)
    throw error
  }
}

export const responsesClient: ChatClient = { stream }
