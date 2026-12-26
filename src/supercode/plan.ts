import path from 'node:path'
import { z } from 'zod'
import { L } from '../core/i18n.ts'

export const planSchema = z.object({
  goal: z.string().min(1).describe('The overall result in one or two sentences'),
  tasks: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/, 'use lowercase letters, digits and hyphens').describe('Short and unique, e.g. "login-form"'),
        kind: z.enum(['explore', 'change']).describe('"explore" only reads and reports; "change" edits files'),
        title: z.string().min(1).max(80).describe('A few words for the user'),
        goal: z.string().min(1).describe('Everything the agent needs to know: what to do, why, relevant paths, decisions already made, constraints. It sees nothing of this conversation'),
        depends_on: z.array(z.string()).optional().describe('IDs of tasks that must be finished first; their reports are passed on'),
        files: z.array(z.string()).optional().describe('Files or directories this task will create, change or delete, relative to the workspace root. Required for "change"'),
        acceptance: z.array(z.string()).optional().describe('Conditions a reviewer can check. Required for "change"'),
        agent: z.string().optional().describe('Name of a custom agent whose role fits'),
      }),
    )
    .min(1),
  checks: z.array(z.string()).optional().describe('Commands that must succeed at the end, e.g. the type check and the tests'),
})
export type Plan = z.output<typeof planSchema>
export type PlanTask = Plan['tasks'][number]

const clean = (f: string): string => path.posix.normalize(f.replace(/\\/g, '/')).replace(/^\.\//, '').replace(/\/$/, '')
/** The part of a path before the first wildcard, ending at a directory. */
const fixed = (f: string): string => {
  const i = f.search(/[*?[{]/)
  return i < 0 ? f : f.slice(0, Math.max(0, f.lastIndexOf('/', i)))
}
/** Whether two tasks could touch the same file. Errs on the side of yes. */
export function overlaps(a: PlanTask, b: PlanTask): boolean {
  if (a.kind !== 'change' || b.kind !== 'change') return false
  const A = (a.files ?? []).map(f => fixed(clean(f)))
  const B = (b.files ?? []).map(f => fixed(clean(f)))
  if (!A.length || !B.length) return true
  return A.some(x => B.some(y => x === y || !x || !y || x === '.' || y === '.' || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)))
}

/** Problems that make a plan impossible to run; empty when it is fine. */
export function checkPlan(p: Plan, o: { agents: string[]; maxAgents: number }): string[] {
  const out: string[] = []
  const ids = new Set<string>()
  for (const t of p.tasks) {
    if (ids.has(t.id)) out.push(`The id "${t.id}" is used twice.`)
    ids.add(t.id)
  }
  for (const t of p.tasks) {
    for (const d of t.depends_on ?? []) if (!ids.has(d)) out.push(`Task "${t.id}" depends on "${d}", which does not exist.`)
    if (t.kind === 'change') {
      if (!t.files?.length) out.push(`Task "${t.id}" changes files but names none in "files".`)
      if (!t.acceptance?.length) out.push(`Task "${t.id}" has no "acceptance" conditions.`)
    }
    for (const f of t.files ?? []) if (path.isAbsolute(f) || /^[A-Za-z]:/.test(f) || clean(f).startsWith('..')) out.push(`Task "${t.id}": "${f}" is not a path inside the workspace.`)
    if (t.agent && !o.agents.includes(t.agent)) out.push(`Task "${t.id}": there is no agent "${t.agent}". Available: ${o.agents.join(', ') || 'none'}.`)
  }
  if (!out.length) {
    const done = new Set<string>()
    let left = p.tasks
    while (left.length) {
      const next = left.filter(t => (t.depends_on ?? []).every(d => done.has(d)))
      if (!next.length) {
        out.push(`These tasks depend on each other in a circle: ${left.map(t => t.id).join(', ')}.`)
        break
      }
      for (const t of next) done.add(t.id)
      left = left.filter(t => !done.has(t.id))
    }
  }
  const n = scale(p).least
  if (n > o.maxAgents) out.push(`The plan needs at least ${n} agents, but the limit is ${o.maxAgents}. Combine tasks.`)
  return out
}

/** Every changing task gets a worker and a reviewer. */
export function scale(p: Plan): { least: number; explore: number; change: number } {
  const change = p.tasks.filter(t => t.kind === 'change').length
  return { change, explore: p.tasks.length - change, least: p.tasks.length + change }
}

/** What the user confirms before anything starts. */
export function planText(p: Plan, o: { concurrency: number; maxAgents: number; tokenBudget?: number | undefined; isolated: boolean }): string {
  const s = scale(p)
  const out = [p.goal, '']
  p.tasks.forEach((t, i) => {
    out.push(`${i + 1}. ${t.id} · ${t.kind === 'explore' ? L('探索', 'explore') : L('修改', 'change')}${t.agent ? ` · ${t.agent}` : ''}: ${t.title}`)
    if (t.depends_on?.length) out.push(`   ${L('依赖', 'after')}: ${t.depends_on.join(', ')}`)
    if (t.files?.length) out.push(`   ${L('文件', 'files')}: ${t.files.join(', ')}`)
    for (const a of t.acceptance ?? []) out.push(`   ${L('验收', 'accept')}: ${a}`)
  })
  if (p.checks?.length) out.push('', `${L('最后运行', 'Run at the end')}: ${p.checks.join('  ·  ')}`)
  out.push(
    '',
    L(`预计至少 ${s.least} 个子 Agent（${s.explore} 个探索，${s.change} 个修改各配 1 个审查），返工会更多；上限 ${o.maxAgents} 个，同时最多 ${o.concurrency} 个${o.tokenBudget ? `，token 预算 ${o.tokenBudget}` : ''}。`, `At least ${s.least} sub-agents (${s.explore} exploring, ${s.change} changing with one reviewer each), more if work has to be redone; at most ${o.maxAgents} in total and ${o.concurrency} at a time${o.tokenBudget ? `, token budget ${o.tokenBudget}` : ''}.`),
    o.isolated
      ? L('修改先在独立的 git worktree 里完成，审查通过后再合并到你的工作目录，不会提交。', 'Changes are made in separate git worktrees and merged into your working directory after review. Nothing is committed.')
      : L('这里不能用 git worktree：修改会直接写进工作目录，修改任务逐个执行。', 'Git worktrees cannot be used here: changes go straight into the working directory, one changing task at a time.'),
  )
  return out.join('\n')
}
