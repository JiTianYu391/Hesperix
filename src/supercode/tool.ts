import { z } from 'zod'
import { L } from '../core/i18n.ts'
import { defineTool, type Tool, ToolError } from '../tools/tool.ts'
import { checkPlan, type Plan, planSchema, planText } from './plan.ts'
import { reportText, Run, type RunHost, type Verdict } from './run.ts'
import { Worktrees } from './worktree.ts'

export interface OrchestrateHost extends Omit<RunHost, 'progress' | 'limits'> {
  readonly limits: RunHost['limits']
  /** Why orchestration is not possible right now. */
  unavailable(p: Plan): string | undefined
  agents(): string[]
  isGit: boolean
  /** Shows the plan; resolves with the user's answer. */
  approve(text: string, signal: AbortSignal): Promise<{ ok: true } | { ok: false; reason?: string }>
  onRun(run: Run): () => void
}

export function orchestrateTool(host: OrchestrateHost): Tool {
  return defineTool({
    name: 'orchestrate',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    label: 'Orchestrate',
    description: `Carry out a large job with several agents, following a task graph you design. Only available while the user has supercode switched on; otherwise it is refused.

- Tasks run as soon as everything in depends_on is finished, at the same time where possible. Tasks whose files overlap run one after the other.
- Each change is made in a separate copy, examined by an independent reviewer, redone up to twice, and then merged into the working directory. Nothing is committed.
- The agents see nothing of this conversation: write everything they need into goal.
- The user confirms the plan before it starts. The result lists what was done, which files changed, and what remains open.`,
    input: planSchema,
    title: i => i.goal.slice(0, 100),
    access: () => ({ kind: 'agent', name: 'orchestrate' }),
    async run(plan, ctx) {
      const no = host.unavailable(plan)
      if (no) throw new ToolError(no)
      const { limits } = host
      const bad = checkPlan(plan, { agents: host.agents(), maxAgents: limits.maxAgents })
      if (bad.length) throw new ToolError(`The plan cannot be run:\n${bad.map(b => `- ${b}`).join('\n')}`)
      const changes = plan.tasks.some(t => t.kind === 'change')
      const trees = changes && host.isGit ? await Worktrees.open(host.root) : null
      try {
        const a = await host.approve(planText(plan, { ...limits, isolated: !changes || !!trees }), ctx.signal)
        if (!a.ok) throw new ToolError(a.reason ? `The user did not accept the plan and says: ${a.reason}` : 'The user did not accept the plan. Ask what they want instead.')
        const run = new Run(plan, { ...host, limits, progress: ctx.progress }, trees, ctx.signal)
        const release = host.onRun(run)
        try {
          const r = await run.start()
          const done = r.tasks.filter(t => t.state === 'done').length
          const files = new Set(r.tasks.flatMap(t => (t.state === 'done' ? t.files : []))).size
          const failed = r.checks.filter(c => c.state === 'failed').length
          const open = done < r.tasks.length || failed > 0
          return {
            text: reportText(r), isError: done === 0,
            display: { kind: 'summary', text: L(`${done}/${r.tasks.length} 个任务完成 · 改动 ${files} 个文件 · ${r.agents} 个 Agent${failed ? ` · ${failed} 项检查失败` : ''}${open ? ' · 有未解决的问题' : ''}`, `${done}/${r.tasks.length} tasks done · ${files} files changed · ${r.agents} agents${failed ? ` · ${failed} checks failed` : ''}${open ? ' · open problems' : ''}`) },
          }
        } finally {
          release()
        }
      } finally {
        await trees?.close()
      }
    },
  })
}

/** How a reviewer hands in its conclusion. Part of every team agent's list, but only reviewers may call it. */
export const verdictTool = (submit: (v: Verdict) => void): Tool =>
  defineTool({
    name: 'verdict',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    label: 'Verdict',
    description: 'Reviewers only: hand in the conclusion of a review, exactly once, at the end.',
    input: z.object({
      ok: z.boolean().describe('true when you tried to break the work and could not'),
      problems: z.array(z.string()).optional().describe('One entry per real problem: what goes wrong, in which situation, where (path:line)'),
    }),
    title: i => (i.ok ? 'ok' : `${i.problems?.length ?? 0} problems`),
    access: () => ({ kind: 'none' }),
    async run(i) {
      submit({ ok: i.ok && !i.problems?.length, problems: i.problems ?? [] })
      return { text: 'Noted. Finish with one short sentence.' }
    },
  })
