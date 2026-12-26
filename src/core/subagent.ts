import type { PermissionMode } from '../permission/engine.ts'
import type { Tool } from '../tools/tool.ts'
import { Agent, type AgentOptions, type Target } from './agent.ts'
import type { AgentEvent, TurnResult } from './events.ts'
import type { TaskRegistry } from './tasks.ts'
import { userText } from './types.ts'

export interface SubAgentRequest {
  name: string
  prompt: string
  system: string
  tools: Tool[]
  mode?: PermissionMode
  refuse?(tool: string): string | undefined
  target?(): Target
  maxSteps?: number
  cwd?: string
  root?: string
  permissions?: AgentOptions['permissions']
  hooks?: AgentOptions['hooks']
  run?: string
  phase?: string
  /** Said once, together with the task. */
  notes?: string[]
  signal: AbortSignal
  onEvent?(e: AgentEvent): void
}

export type SubAgentHost = Pick<AgentOptions, 'cwd' | 'root' | 'target' | 'permissions' | 'ask' | 'hooks' | 'extraAllow' | 'cacheKey' | 'gatePrefix' | 'spent'> & { tasks: TaskRegistry }

/** Runs one sub-agent to completion under the same permissions as the main agent. */
export const runSubAgent = (host: SubAgentHost, r: SubAgentRequest, taskId?: string): Promise<TurnResult> => startSubAgent(host, r, taskId).send(r.prompt)

/** A sub-agent that keeps its conversation between messages. */
export function startSubAgent(host: SubAgentHost, r: SubAgentRequest, taskId?: string): { id: string; send(prompt: string): Promise<TurnResult> } {
  const { tasks } = host
  const hooks = r.hooks ?? host.hooks
  const id = taskId ?? tasks.create({ name: r.name, prompt: r.prompt, ...(r.run ? { run: r.run } : {}), ...(r.phase ? { phase: r.phase } : {}) }).id
  const signal = AbortSignal.any([r.signal, tasks.signal(id)])
  const usage = { input: 0, output: 0 }
  let steps = 0
  const notes = [...(r.notes ?? [])]
  const log: string[] = []
  const agent = new Agent({
    cwd: r.cwd ?? host.cwd,
    root: r.root ?? host.root,
    target: r.target ?? host.target,
    tools: () => r.tools,
    system: r.system,
    stateRoot: host.root,
    ...(host.cacheKey ? { cacheKey: host.cacheKey } : {}),
    ...(host.gatePrefix ? { gatePrefix: host.gatePrefix } : {}),
    ...(host.spent ? { spent: host.spent } : {}),
    notes: restart => (restart ? (r.notes ?? []) : notes.splice(0)),
    permissions: r.permissions ?? host.permissions,
    ask: host.ask,
    ...(host.extraAllow ? { extraAllow: host.extraAllow } : {}),
    ...(r.mode ? { mode: r.mode } : {}),
    ...(r.refuse ? { refuse: r.refuse } : {}),
    // Prompt and stop hooks belong to the user's own turns.
    hooks: hooks && { ...bindHooks(hooks), userPromptSubmit: async () => ({}), stop: async () => ({}) },
    name: r.name,
    maxSteps: r.maxSteps ?? 100,
    gate: () => tasks.gate(id),
    emit(e) {
      r.onEvent?.(e)
      if (e.type === 'tool_start') {
        log.push(`${e.label}(${e.title})`)
        if (log.length > 50) log.shift()
        tasks.update(id, { activity: `${e.label}(${e.title})`, log: [...log] })
      } else if (e.type === 'assistant') {
        usage.input += e.message.usage?.input ?? 0
        usage.output += e.message.usage?.output ?? 0
        tasks.update(id, { usage: { ...usage }, steps: ++steps })
      }
    },
  })
  return {
    id,
    async send(prompt) {
      if (signal.aborted) return { reason: 'aborted', text: '', ms: 0, usage: { input: 0, output: 0 }, steps: 0 }
      tasks.start(id)
      const res = await agent.run(userText(prompt), signal).catch((e): TurnResult => ({ reason: 'error', text: String((e as Error).message), ms: 0, usage, steps }))
      tasks.update(id, { status: res.reason === 'done' ? 'done' : res.reason === 'aborted' ? 'stopped' : 'failed', endedAt: Date.now(), result: res.text || (res.error?.message ?? '') })
      return res
    },
  }
}

const bindHooks = (h: NonNullable<AgentOptions['hooks']>) => ({ preToolUse: h.preToolUse.bind(h), postToolUse: h.postToolUse.bind(h) })
