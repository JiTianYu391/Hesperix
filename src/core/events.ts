import type { ProviderError } from '../providers/errors.ts'
import type { AssistantMessage, ToolResultBlock, Usage, UserMessage } from './types.ts'

export type TurnEnd = 'done' | 'aborted' | 'error' | 'declined' | 'refusal' | 'limit'
export interface TurnResult {
  reason: TurnEnd
  /** Final text of the assistant. */
  text: string
  ms: number
  usage: Usage
  steps: number
  error?: ProviderError
}

/** Everything the core tells its front ends. Nothing here depends on a user interface. */
export type AgentEvent =
  | { type: 'turn_start'; message: UserMessage }
  /** A request was sent; nothing has come back yet. */
  | { type: 'request'; effort?: string }
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  /** The model is writing the arguments of a call. */
  | { type: 'tool_draft'; id: string; name: string; chars: number }
  | { type: 'usage'; usage: Usage }
  | { type: 'assistant'; message: AssistantMessage }
  /** The partial reply shown so far is void; another attempt follows. */
  | { type: 'retry'; error: ProviderError; attempt: number; max: number; delayMs: number }
  | { type: 'tool_start'; id: string; name: string; label: string; title: string; input: Record<string, unknown> }
  | { type: 'tool_progress'; id: string; text: string }
  | { type: 'tool_end'; id: string; result: ToolResultBlock; ms: number }
  /** A message the user sent while the agent was working has reached the model. */
  | { type: 'steer'; message: UserMessage }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; text: string }
  | { type: 'compact_start'; auto: boolean }
  | { type: 'compact_end'; ok: boolean; summary?: string }
  /** Something happened inside a sub-agent started by tool call `id`. */
  | { type: 'agent'; id: string; name: string; event: AgentEvent }
  | { type: 'turn_end'; result: TurnResult }
