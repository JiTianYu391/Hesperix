import { z } from 'zod'
import type { FileDiff, ImageBlock, JsonSchema, ToolDisplay, ToolSpec } from '../core/types.ts'
import type { Access } from '../permission/rules.ts'

export interface ToolOutput {
  /** What the model reads. */
  text: string
  isError?: boolean
  display?: ToolDisplay
  images?: ImageBlock[]
}

export interface ReadMark {
  /** The call whose result holds the lines. */
  id: string
  mtimeMs: number
  size: number
  from: number
  to: number
  /** End of the range that was asked for; the page may have ended earlier. */
  asked: number
}

export interface ToolContext {
  cwd: string
  /** Workspace root: the repository, or cwd outside of one. */
  root: string
  signal: AbortSignal
  /** Shows partial output while the tool runs. */
  progress(text: string): void
  callId: string
  /** Files read in this conversation, with the modification time seen. */
  seen: Map<string, number>
  /** Which lines of which files are in the conversation right now. */
  reads: Map<string, ReadMark[]>
  /** Stores a long text and returns its path. */
  keep(text: string): string | undefined
}

export interface Tool<I = any> {
  name: string
  description: string
  schema: JsonSchema
  /** Turns raw arguments into checked ones; throws with a message for the model. */
  parse(input: Record<string, unknown>): I
  /** Short argument summary for the interface, e.g. a path. */
  title(input: I): string
  /** Label shown instead of the tool name, e.g. `Read`. */
  label: string
  /** What the call needs permission for. */
  access(input: I, ctx: Pick<ToolContext, 'cwd' | 'root'>): Access
  /** Changes to show before asking. Throwing here rejects the call before anyone is asked. */
  preview?(input: I, ctx: Pick<ToolContext, 'cwd' | 'root' | 'seen'>): FileDiff[]
  /** May run at the same time as other parallel calls. */
  parallel?: boolean
  annotations?: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean }
  run(input: I, ctx: ToolContext): Promise<ToolOutput>
  /** For a tool that only passes on to another: permissions, hooks and the interface then deal with that one. */
  resolve?(input: I): { tool: Tool; input: Record<string, unknown> }
}

/** An expected failure: its message goes to the model as is. */
export class ToolError extends Error {}

/** Removes noise that some vendors reject and models do not need. */
export function toSchema(s: z.ZodType): JsonSchema {
  const j = z.toJSONSchema(s, { io: 'input' }) as JsonSchema
  delete j.$schema
  return j
}

export function defineTool<S extends z.ZodObject>(t: Omit<Tool<z.output<S>>, 'schema' | 'parse'> & { input: S }): Tool<z.output<S>> {
  const { input, ...rest } = t
  let schema: JsonSchema | undefined
  return {
    ...rest,
    get schema() {
      return (schema ??= toSchema(input))
    },
    parse(raw) {
      const r = input.safeParse(raw)
      if (r.success) return r.data
      throw new ToolError(`Invalid arguments for ${t.name}: ${r.error.issues.map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`)
    },
  }
}

export const toolSpec = (t: Tool): ToolSpec => ({ name: t.name, description: t.description, schema: t.schema, ...(t.annotations ? { annotations: t.annotations } : {}) })

/** Shortens a long result and says where the rest is. */
export function shorten(s: string, max: number, ctx: Pick<ToolContext, 'keep'>, note?: string): string {
  if (s.length <= max) return s
  const file = ctx.keep(s)
  return clip(s, max, file ? `the full text is in ${file}: use grep or read with offset on it` : note)
}

/** Keeps the start and the end, which is where commands put what matters. */
export function clip(s: string, max: number, note = 'use a narrower command to see the rest'): string {
  if (s.length <= max) return s
  const head = Math.floor(max * 0.4)
  const tail = max - head
  return `${s.slice(0, head)}\n\n[… ${s.length - max} characters omitted; ${note} …]\n\n${s.slice(-tail)}`
}
