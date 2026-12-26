import type { AssistantMessage, Message, ToolSpec, Usage } from '../core/types.ts'
import type { ModelInfo } from './models.ts'
import type { Endpoint } from './registry.ts'

export interface ChatRequest {
  conversationId?: string
  cwd?: string
  endpoint: Endpoint
  model: ModelInfo
  system: string
  messages: Message[]
  tools: ToolSpec[]
  /** A level from the model's list, 'off' to disable thinking, or undefined for the vendor default. */
  effort?: string | undefined
  maxTokens?: number
  /** Opaque routing key for a conversation or shared static prefix. */
  cacheKey?: string
  signal?: AbortSignal
}

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  | { type: 'tool_start'; id: string; name: string }
  | { type: 'tool_input'; id: string; delta: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'done'; message: AssistantMessage }

export interface ChatClient {
  stream(req: ChatRequest): AsyncIterable<StreamEvent>
}

/** Raw payloads are only valid for the endpoint and protocol that produced them. */
export const endpointKey = (e: Endpoint): string => `${e.adapter.responses ? (e.chatgpt ? 'chatgpt' : 'responses') : e.protocol}:${e.baseURL}`

export async function clientFor(e: Endpoint): Promise<ChatClient> {
  if (e.protocol === 'claude-agent') return (await import('./claude-agent.ts')).claudeAgentClient
  if (e.protocol === 'anthropic') return (await import('./anthropic.ts')).anthropicClient
  if (e.adapter.responses) return (await import('./responses.ts')).responsesClient
  return (await import('./openai.ts')).openaiClient
}

/** Tool arguments must be a JSON object; anything else is reported back to the model. */
export function parseArgs(json: string): { input: Record<string, unknown>; invalid?: string } {
  if (!json.trim()) return { input: {} }
  try {
    const v: unknown = JSON.parse(json)
    if (v && typeof v === 'object' && !Array.isArray(v)) return { input: v as Record<string, unknown> }
  } catch {
    // Reported below.
  }
  return { input: {}, invalid: json.slice(0, 2000) }
}
