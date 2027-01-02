import { z } from 'zod'
import type { AgentEvent, TurnResult } from '../core/events.ts'
import { L } from '../core/i18n.ts'
import { defineTool, type Tool, ToolError } from './tool.ts'

export interface AgentType {
  name: string
  description: string
}
export interface TaskHost {
  types(): AgentType[]
  spawn(type: string, name: string, prompt: string, signal: AbortSignal, onEvent: (e: AgentEvent) => void): Promise<TurnResult>
  emit(id: string, name: string, e: AgentEvent): void
}

export function taskTool(host: TaskHost): Tool {
  return defineTool({
    name: 'task',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    label: 'Task',
    get description() {
      return `Start a sub-agent that works on its own and returns one final report.

- Types: ${host.types().map(t => `"${t.name}" (${t.description})`).join('; ')}.
- Good uses: searching a large codebase when you are not sure where to look, independent pieces of work, a second look at finished work. Do not use it for something one or two calls of your own can do.
- The sub-agent sees nothing of this conversation. Put everything it needs into prompt: the goal, relevant paths, constraints, and what the report must contain.
- Independent tasks: make several calls in one reply, they run in parallel. Do not let two agents change the same files.
- The user does not see the report. Check it and pass on what matters.`
    },
    input: z.object({
      description: z.string().min(1).max(100).describe('Three to six words for the user'),
      prompt: z.string().min(1).describe('The complete task'),
      agent: z.string().optional().describe('Type of sub-agent (default "general")'),
    }),
    parallel: true,
    title: i => i.description,
    access: i => ({ kind: 'agent', name: i.agent ?? 'general' }),
    async run(i, ctx) {
      const type = i.agent ?? 'general'
      if (!host.types().some(t => t.name === type)) throw new ToolError(`There is no agent type "${type}". Available: ${host.types().map(t => t.name).join(', ')}`)
      const r = await host.spawn(type, i.description, i.prompt, ctx.signal, e => host.emit(ctx.callId, i.description, e))
      const ok = r.reason === 'done'
      const head = ok ? '' : `[The sub-agent did not finish: ${r.reason}${r.error ? `, ${r.error.message}` : ''}]\n`
      const s = Math.round(r.ms / 1000)
      return { text: head + (r.text || '(no report)'), isError: !ok, display: { kind: 'summary', text: ok ? L(`完成 · ${r.steps} 步 · ${s}s`, `Done · ${r.steps} steps · ${s}s`) : L(`未完成 · ${s}s`, `Not finished · ${s}s`) } }
    },
  })
}
