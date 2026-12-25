import type { FileDiff } from './types.ts'

/** What the core needs from the hook system; the implementation lives in src/hooks. */
export interface PreToolResult {
  deny?: string
  /** 'allow' answers an ordinary question; it never overrides a deny rule or a safeguard. */
  decision?: 'allow' | 'ask'
  input?: Record<string, unknown>
  context?: string
}
export interface HookRunner {
  preToolUse(name: string, input: Record<string, unknown>, id: string, signal: AbortSignal): Promise<PreToolResult>
  postToolUse(name: string, input: Record<string, unknown>, id: string, output: { text: string; isError: boolean; files?: FileDiff[] }, signal: AbortSignal): Promise<{ context?: string; stop?: string }>
  userPromptSubmit(prompt: string, signal: AbortSignal): Promise<{ block?: string; context?: string }>
  /** Returning `continue` keeps the agent working with that text as the reason. */
  stop(last: string, active: boolean, signal: AbortSignal): Promise<{ continue?: string }>
}
