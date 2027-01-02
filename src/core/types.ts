/** Provider-neutral conversation model. */
export interface TextBlock {
  type: 'text'
  text: string
  /** Written by the program for the model; the interface does not show it. */
  hidden?: boolean
}
export interface ThinkingBlock {
  type: 'thinking'
  text: string
  ms?: number
}
export interface ToolCallBlock {
  type: 'tool_call'
  id: string
  name: string
  input: Record<string, unknown>
  /** Set when the model produced arguments that are not a JSON object. */
  invalid?: string
}
export interface ToolResultBlock {
  type: 'tool_result'
  id: string
  name: string
  text: string
  isError?: boolean
  /** Data for the interface only; never sent to the model. */
  display?: ToolDisplay
}
export interface ImageBlock {
  type: 'image'
  mediaType: string
  /** base64 */
  data: string
}
export type Block = TextBlock | ThinkingBlock | ToolCallBlock | ToolResultBlock | ImageBlock

export interface Usage {
  /** Prompt tokens including cached ones. */
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
}
export type StopReason = 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'pause' | 'aborted' | 'other'

export interface UserMessage {
  role: 'user'
  blocks: Block[]
  /** `reminder` and `summary` are written by the program, not typed by the person. */
  origin?: 'user' | 'reminder' | 'summary'
  /** What the interface shows instead of the expanded text. */
  label?: string
}
export interface AssistantMessage {
  role: 'assistant'
  blocks: Block[]
  /** Exact vendor payload, replayed verbatim to the endpoint that produced it. */
  raw?: { endpoint: string; model: string; content: unknown }
  usage?: Usage
  stop?: StopReason
  model?: string
}
export type Message = UserMessage | AssistantMessage

export interface DiffLine {
  kind: 'add' | 'del' | 'ctx' | 'gap'
  oldNo?: number
  newNo?: number
  text: string
}
export interface FileDiff {
  path: string
  op: 'create' | 'modify' | 'delete'
  added: number
  removed: number
  lines: DiffLine[]
}
export type ToolDisplay =
  | { kind: 'diff'; files: FileDiff[] }
  | { kind: 'summary'; text: string }
  | { kind: 'todos'; items: TodoItem[] }

export interface TodoItem {
  text: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface JsonSchema {
  type?: string
  [k: string]: unknown
}
export interface ToolSpec {
  name: string
  description: string
  schema: JsonSchema
  annotations?: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean }
}

export const textOf = (m: Message): string => m.blocks.flatMap(b => (b.type === 'text' && !b.hidden ? [b.text] : [])).join('')
export const userText = (text: string, origin: UserMessage['origin'] = 'user'): UserMessage => ({ role: 'user', blocks: [{ type: 'text', text }], origin })
/** Wraps a note from the program so the model can tell it from the user's words. */
export const reminder = (text: string): TextBlock => ({ type: 'text', text: `<reminder>\n${text}\n</reminder>`, hidden: true })
export const toolCalls = (m: Message): ToolCallBlock[] => m.blocks.filter((b): b is ToolCallBlock => b.type === 'tool_call')
