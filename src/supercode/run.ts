import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { TurnResult } from '../core/events.ts'
import { L } from '../core/i18n.ts'
import { projectStateDir } from '../core/paths.ts'
import type { FileDiff } from '../core/types.ts'
import type { PermissionMode } from '../permission/engine.ts'
import { clip } from '../tools/tool.ts'
import { overlaps, type Plan, type PlanTask } from './plan.ts'
import { conflictPrompt, type DependencyReport, explorePrompt, remindVerdict, reviewPrompt, reworkPrompt, workPrompt } from './prompts.ts'
import type { Worktrees } from './worktree.ts'

export const REWORK_ROUNDS = 2
const REPORT = 6000

export interface Verdict {
  ok: boolean
  problems: string[]
}
export type Phase = 'explore' | 'work' | 'review'
export interface Job {
  run: string
  name: string
  phase: Phase
  /** Directory of a worktree; undefined = the user's own. */
  dir?: string
  /** Custom agent whose limits and model apply. */
  agent?: string
  signal: AbortSignal
  onVerdict?(v: Verdict): void
}
/** An agent that can be sent further messages. */
export interface Worker {
  send(prompt: string): Promise<TurnResult>
}
export interface RunHost {
  root: string
  /** Working directory below the root, '' at the top. */
  sub: string
  limits: { concurrency: number; maxAgents: number; tokenBudget?: number | undefined }
  mode(): PermissionMode
  spawn(j: Job): Worker
  /** Tokens used by the agents of a run so far. */
  spent(run: string): number
  /** Prompt of a custom agent. */
  speciality(agent: string): string | undefined
  /** Whether changes may be written to the user's directory; asks if needed. */
  allowMerge(title: string, files: string[], diffs: () => Promise<FileDiff[]>, signal: AbortSignal): Promise<{ ok: true } | { ok: false; reason: string }>
  /** Runs a command under the usual permissions. */
  command(cmd: string, dir: string, signal: AbortSignal): Promise<{ ok: boolean; output: string; refused?: boolean }>
  progress(text: string): void
}

export type TaskState = 'waiting' | 'running' | 'reviewing' | 'merging' | 'done' | 'failed' | 'skipped'
export interface Outcome {
  task: PlanTask
  state: TaskState
  report: string
  files: string[]
  problems: string[]
  /** Rounds of rework that were needed. */
  rounds: number
  reviewed: boolean
  /** Work that was not merged. */
  patch?: string
}
export interface CheckResult {
  command: string
  state: 'passed' | 'failed' | 'failed-before' | 'not-run'
  output: string
}
export interface RunResult {
  tasks: Outcome[]
  checks: CheckResult[]
  /** Why the run ended early. */
  stopped?: string
  agents: number
  tokens: number
}

class Limit extends Error {}
let counter = 0

/** Runs a checked plan: order by dependencies, isolation, review, rework, merge, final checks. */
export class Run {
  readonly id = `run${++counter}`
  private readonly plan: Plan
  private readonly host: RunHost
  private readonly trees: Worktrees | null
  private readonly out: Outcome[]
  private readonly stopper = new AbortController()
  private readonly signal: AbortSignal
  private agents = 0
  private active = 0
  private readonly queue: (() => void)[] = []
  private merging: Promise<unknown> = Promise.resolve()
  private stopped: string | undefined
  private startTree = ''

  constructor(plan: Plan, host: RunHost, trees: Worktrees | null, signal: AbortSignal) {
    this.plan = plan
    this.host = host
    this.trees = trees
    this.signal = AbortSignal.any([signal, this.stopper.signal])
    this.out = plan.tasks.map(task => ({ task, state: 'waiting', report: '', files: [], problems: [], rounds: 0, reviewed: false }))
  }

  async start(): Promise<RunResult> {
    const { trees } = this
    if (trees) this.startTree = await trees.tree(this.host.root)
    await this.schedule()
    const checks = await this.checks()
    return { tasks: this.out, checks, agents: this.agents, tokens: this.host.spent(this.id), ...(this.stopped ? { stopped: this.stopped } : {}) }
  }

  // --- Order ----------------------------------------------------------------

  private schedule(): Promise<void> {
    const of = (id: string) => this.out.find(o => o.task.id === id)!
    const over = (o: Outcome) => o.state === 'done' || o.state === 'failed' || o.state === 'skipped'
    return new Promise(resolve => {
      const next = () => {
        for (let again = true; again; ) {
          again = false
          for (const o of this.out) {
            if (o.state !== 'waiting') continue
            const deps = (o.task.depends_on ?? []).map(of)
            const broken = deps.find(d => d.state === 'failed' || d.state === 'skipped')
            if (broken || this.stopped || this.signal.aborted) {
              o.state = 'skipped'
              o.problems.push(broken ? `Not started, because "${broken.task.id}" was not finished.` : 'Not started, because the run was stopped.')
              again = true
              continue
            }
            if (deps.some(d => !over(d))) continue
            // Tasks that may touch the same file go one after the other; without isolation, all changes do.
            const i = this.out.indexOf(o)
            const blocked = this.out.some((x, k) => {
              if (x === o || over(x) || !(this.trees ? overlaps(o.task, x.task) : o.task.kind === 'change' && x.task.kind === 'change')) return false
              // Only a task that could start itself has priority, otherwise two could wait for each other.
              return x.state !== 'waiting' || (k < i && (x.task.depends_on ?? []).every(d => over(of(d))))
            })
            if (blocked) continue
            o.state = 'running'
            void this.task(o)
              .catch((e: unknown) => {
                o.state = 'failed'
                o.problems.push(e instanceof Limit ? e.message : `Internal error: ${(e as Error).message}`)
              })
              .then(next)
          }
        }
        this.show()
        if (this.out.every(over)) resolve()
      }
      next()
    })
  }

  private show(extra = ''): void {
    const over = this.out.filter(o => o.state === 'done' || o.state === 'failed' || o.state === 'skipped').length
    const word: Partial<Record<TaskState, string>> = { reviewing: L('审查中', 'in review'), merging: L('合并中', 'merging') }
    const now = this.out.filter(o => o.state === 'running' || o.state === 'reviewing' || o.state === 'merging').map(o => `${o.task.title}${word[o.state] ? ` (${word[o.state]})` : ''}`)
    this.host.progress([`${L(`任务 ${over}/${this.out.length}`, `Tasks ${over}/${this.out.length}`)} · ${L(`已用 ${this.agents} 个 Agent`, `${this.agents} agents used`)} · /tasks`, ...(extra ? [extra] : now.length ? [now.join(' · ')] : [])].join('\n'))
  }
  private set(o: Outcome, s: TaskState): void {
    o.state = s
    this.show()
  }

  // --- Agents ---------------------------------------------------------------

  private halt(why: string): never {
    this.stopped ??= why
    this.stopper.abort()
    throw new Limit(why)
  }
  private overBudget(): string | undefined {
    const { tokenBudget } = this.host.limits
    return tokenBudget && this.host.spent(this.id) >= tokenBudget ? `The token budget of ${tokenBudget} is used up.` : undefined
  }
  private spawn(j: Omit<Job, 'run' | 'signal'>): Worker {
    if (this.agents >= this.host.limits.maxAgents) this.halt(`The limit of ${this.host.limits.maxAgents} agents is reached.`)
    this.agents++
    const w = this.host.spawn({ ...j, run: this.id, signal: this.signal })
    return {
      send: async prompt => {
        // One slot per working agent, not per task: waiting for a review costs nothing.
        if (this.active >= this.host.limits.concurrency) await new Promise<void>(r => this.queue.push(r))
        else this.active++
        try {
          const over = this.overBudget()
          if (over) this.halt(over)
          if (this.signal.aborted) return { reason: 'aborted', text: '', ms: 0, usage: { input: 0, output: 0 }, steps: 0 }
          return await w.send(prompt)
        } finally {
          const next = this.queue.shift()
          if (next) next()
          else this.active--
        }
      },
    }
  }
  /** Called whenever an agent has used tokens. */
  spentMore(): void {
    const over = this.overBudget()
    if (over && !this.stopped) {
      this.stopped = over
      this.stopper.abort()
    }
  }
  private deps(t: PlanTask): DependencyReport[] {
    return (t.depends_on ?? []).map(d => {
      const o = this.out.find(x => x.task.id === d)!
      return { id: d, title: o.task.title, text: clip(o.report, REPORT, 'shortened') }
    })
  }
  private ended(r: TurnResult): string {
    if (this.stopped) return this.stopped
    if (r.reason === 'aborted') return 'Stopped by the user.'
    return `The agent did not finish (${r.reason}${r.error ? `: ${r.error.message}` : ''}).`
  }

  private async task(o: Outcome): Promise<void> {
    const t = o.task
    const speciality = t.agent && this.host.speciality(t.agent)
    if (t.kind === 'change') return this.change(o, speciality || undefined)
    const w = this.spawn({ name: t.title, phase: 'explore', ...(t.agent ? { agent: t.agent } : {}) })
    const r = await w.send(explorePrompt(this.plan.goal, t, path.join(this.host.root, this.host.sub), this.deps(t), speciality || undefined))
    o.report = r.text
    if (r.reason === 'done') o.state = 'done'
    else {
      o.state = 'failed'
      o.problems.push(this.ended(r))
    }
  }

  // --- Changes --------------------------------------------------------------

  private async change(o: Outcome, speciality?: string): Promise<void> {
    const { trees, host } = this
    const t = o.task
    if (host.mode() === 'plan') {
      o.state = 'failed'
      o.problems.push('Files cannot be changed in plan mode.')
      return
    }
    let baseTree = trees ? await trees.tree(host.root) : ''
    let base = trees ? await trees.commit(baseTree) : ''
    const dir = trees ? await trees.add(t.id, base) : undefined
    const cwd = path.join(dir ?? host.root, host.sub)
    if (dir) mkdirSync(cwd, { recursive: true })
    let tree = baseTree
    const keep = async () => {
      if (!trees || tree === baseTree) return
      const f = projectStateDir(host.root, 'patches', `${this.id}-${process.pid}-${t.id}.patch`)
      mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 })
      writeFileSync(f, await trees.patch(baseTree, tree), { mode: 0o600 })
      o.patch = f
    }
    try {
      const w = this.spawn({ name: t.title, phase: 'work', ...(dir ? { dir } : {}), ...(t.agent ? { agent: t.agent } : {}) })
      let prompt = workPrompt(this.plan.goal, t, cwd, this.deps(t), speciality)
      for (let round = 0; ; round++) {
        o.rounds = round
        this.set(o, 'running')
        const r = await w.send(prompt)
        o.report = r.text || o.report
        if (trees) {
          tree = await trees.tree(dir!)
          o.files = (await trees.changes(baseTree, tree)).map(c => c.path)
        }
        if (r.reason !== 'done') {
          o.problems = [this.ended(r)]
          break
        }
        this.set(o, 'reviewing')
        const v = await this.review(o, cwd, dir)
        // Tests of the reviewer may have left files behind.
        if (trees && (await trees.tree(dir!)) !== tree) await trees.place(dir!, tree, base)
        if (typeof v === 'string') {
          o.problems = [v]
          break
        }
        o.reviewed = true
        o.problems = v.problems
        if (v.ok) {
          if (!trees) {
            o.problems = []
            o.state = 'done'
            return
          }
          this.set(o, 'merging')
          const m = await this.merge(o, base, tree)
          if (m === 'merged') {
            o.problems = []
            o.state = 'done'
            return
          }
          if (typeof m === 'string') {
            o.problems = [m]
            break
          }
          o.problems = [`Conflicts with changes made meanwhile in: ${m.conflicts.join(', ')}`]
          if (round >= REWORK_ROUNDS) break
          baseTree = m.ours
          base = await trees.commit(baseTree)
          await trees.place(dir!, m.tree, base)
          tree = m.tree
          prompt = conflictPrompt(m.conflicts)
        } else {
          if (round >= REWORK_ROUNDS) break
          prompt = reworkPrompt(v.problems)
        }
      }
      o.state = 'failed'
      await keep()
    } catch (e) {
      await keep().catch(() => {})
      throw e
    } finally {
      if (dir) await trees!.remove(dir)
    }
  }

  private async review(o: Outcome, cwd: string, dir: string | undefined): Promise<Verdict | string> {
    let v: Verdict | undefined
    const w = this.spawn({ name: L(`审查：${o.task.title}`, `Review: ${o.task.title}`), phase: 'review', ...(dir ? { dir } : {}), onVerdict: x => (v = x) })
    let r = await w.send(reviewPrompt(this.plan.goal, o.task, cwd, { report: clip(o.report, REPORT, 'shortened'), files: o.files, diffHint: dir ? 'See the change with: git diff HEAD (new files: git status, then read them).' : 'There is no version control to show the difference; read the files named in the report.' }))
    if (!v && r.reason === 'done') r = await w.send(remindVerdict)
    if (v) return v.ok || v.problems.length ? v : { ok: false, problems: ['The reviewer rejected the work without giving a reason.'] }
    return `The work could not be reviewed. ${r.reason === 'done' ? 'The reviewer gave no verdict.' : this.ended(r)}`
  }

  /** One at a time, so that every merge starts from the result of the one before. */
  private merge(o: Outcome, base: string, theirs: string): Promise<'merged' | string | { conflicts: string[]; tree: string; ours: string }> {
    const { host } = this
    const trees = this.trees!
    const go = async () => {
      let approved = false
      for (;;) {
        const ours = await trees.tree(host.root)
        const m = await trees.merge(base, ours, theirs)
        if (m.conflicts.length) return { ...m, ours }
        const files = (await trees.changes(ours, m.tree)).map(c => c.path)
        if (!files.length) return 'merged' as const
        if (!approved) {
          const a = await host.allowMerge(o.task.title, files, () => trees.diffs(ours, m.tree), this.signal)
          if (!a.ok) return `The change was not merged: ${a.reason}`
          approved = true
          // The user may have edited files while the question was open.
          continue
        }
        await trees.apply(ours, m.tree)
        o.files = files
        return 'merged' as const
      }
    }
    const p = this.merging.then(go)
    this.merging = p.catch(() => {})
    return p
  }

  // --- Final checks ---------------------------------------------------------

  private async checks(): Promise<CheckResult[]> {
    const { host, trees } = this
    const out: CheckResult[] = []
    const cwd = path.join(host.root, host.sub)
    const merged = this.out.some(o => o.task.kind === 'change' && o.state === 'done')
    for (const command of this.plan.checks ?? []) {
      if (!merged || this.signal.aborted) {
        out.push({ command, state: 'not-run', output: merged ? 'The run was stopped.' : 'Nothing was changed.' })
        continue
      }
      this.show(L(`检查：${command}`, `Check: ${command}`))
      let r = await host.command(command, cwd, this.signal)
      if (r.refused) {
        out.push({ command, state: 'not-run', output: r.output })
        continue
      }
      if (!r.ok && trees && (await this.failedBefore(command))) {
        out.push({ command, state: 'failed-before', output: r.output })
        continue
      }
      for (let round = 1; !r.ok && round <= REWORK_ROUNDS && !this.signal.aborted && !this.stopped; round++) {
        const task: PlanTask = {
          id: `fix-${out.length + 1}-${round}`, kind: 'change', title: L(`修复：${command}`, `Fix: ${command}`).slice(0, 80),
          goal: `After the changes of several agents were merged, this command fails:\n${command}\n\nIts output:\n${clip(r.output, 8000, 'shortened')}\n\nFind the cause and fix it. These tasks were carried out:\n${this.out.filter(o => o.state === 'done').map(o => `- ${o.task.title}: ${o.files.join(', ')}`).join('\n')}`,
          files: [...new Set(this.out.flatMap(o => o.files))], acceptance: [`\`${command}\` succeeds, without weakening any test or check`],
        }
        const o: Outcome = { task, state: 'running', report: '', files: [], problems: [], rounds: 0, reviewed: false }
        this.out.push(o)
        await this.task(o).catch((e: Error) => {
          o.state = 'failed'
          o.problems.push(e.message)
        })
        if ((o.state as TaskState) !== 'done') break
        r = await host.command(command, cwd, this.signal)
      }
      out.push({ command, state: r.ok ? 'passed' : 'failed', output: r.output })
    }
    return out
  }
  /** Runs a failing check on the files as they were, to tell old failures from new ones. */
  private async failedBefore(command: string): Promise<boolean> {
    const trees = this.trees!
    const dir = await trees.add('before', await trees.commit(this.startTree))
    try {
      const r = await this.host.command(command, path.join(dir, this.host.sub), this.signal)
      return !r.ok && !r.refused
    } finally {
      await trees.remove(dir)
    }
  }
}

/** What the main conversation gets: conclusions, changes, and what is open. */
export function reportText(r: RunResult): string {
  const out: string[] = []
  const done = r.tasks.filter(o => o.state === 'done')
  out.push(`${done.length} of ${r.tasks.length} tasks finished, ${r.agents} agents, ${r.tokens} tokens.`)
  if (r.stopped) out.push(`The run ended early: ${r.stopped}`)
  for (const o of r.tasks) {
    out.push('', `## ${o.task.id}: ${o.task.title} — ${o.state === 'done' ? `finished${o.task.kind === 'change' ? `, reviewed${o.rounds ? ` after ${o.rounds} rounds of rework` : ''}` : ''}` : o.state === 'skipped' ? 'not started' : 'NOT finished'}`)
    if (o.files.length) out.push(`${o.state === 'done' ? 'Changed' : 'Not merged'}: ${o.files.slice(0, 60).join(', ')}${o.files.length > 60 ? ` and ${o.files.length - 60} more` : ''}`)
    for (const p of o.problems) out.push(`Open: ${p}`)
    if (o.patch) out.push(`The unmerged work is kept as a patch in ${o.patch}`)
    if (o.report) out.push(clip(o.report, 2500, 'shortened'))
  }
  if (r.checks.length) {
    out.push('', '## Checks')
    const word = { passed: 'passed', failed: 'FAILED', 'failed-before': 'fails, and failed before this run as well', 'not-run': 'NOT run' }
    for (const c of r.checks) out.push(`- ${c.command}: ${word[c.state]}${c.state === 'passed' ? '' : `\n${clip(c.output, 2000, 'shortened')}`}`)
  }
  return out.join('\n')
}
