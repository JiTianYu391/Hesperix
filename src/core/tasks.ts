import type { Usage } from './types.ts'

export type TaskStatus = 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'stopped'
export interface TaskInfo {
  id: string
  /** Orchestration run this belongs to; absent for single sub-agents. */
  run?: string
  phase?: string
  name: string
  prompt: string
  status: TaskStatus
  startedAt?: number
  endedAt?: number
  usage: Usage
  steps: number
  /** What it is doing right now, e.g. `Read(src/a.ts)`. */
  activity?: string
  /** Recent tool calls, newest last. */
  log: string[]
  result?: string
}

/** Live list of sub-agents. The /tasks panel and the scheduler share it. */
export class TaskRegistry {
  private readonly items = new Map<string, { info: TaskInfo; abort: AbortController; wake: (() => void)[] }>()
  private readonly listeners = new Set<() => void>()
  private n = 0

  get list(): TaskInfo[] {
    return [...this.items.values()].map(t => t.info)
  }
  get active(): number {
    return this.list.filter(t => t.status === 'running' || t.status === 'paused').length
  }
  subscribe(f: () => void): () => void {
    this.listeners.add(f)
    return () => void this.listeners.delete(f)
  }
  changed(): void {
    for (const f of this.listeners) f()
  }

  create(o: Pick<TaskInfo, 'name' | 'prompt'> & { run?: string; phase?: string }): TaskInfo {
    const info: TaskInfo = { ...o, id: `a${++this.n}`, status: 'queued', usage: { input: 0, output: 0 }, steps: 0, log: [] }
    this.items.set(info.id, { info, abort: new AbortController(), wake: [] })
    // Finished entries only matter for a while.
    if (this.items.size > 300) for (const [id, t] of this.items) if (t.info.endedAt && this.items.size > 200) this.items.delete(id)
    this.changed()
    return info
  }
  update(id: string, change: Partial<TaskInfo>): void {
    const t = this.items.get(id)
    if (!t) return
    Object.assign(t.info, change)
    this.changed()
  }
  /** Marks an agent as working, for the first time or again. */
  start(id: string): void {
    const t = this.items.get(id)
    if (!t) return
    delete t.info.endedAt
    this.update(id, { status: 'running', startedAt: t.info.startedAt ?? Date.now() })
  }
  spent(run: string): number {
    return this.list.reduce((n, t) => (t.run === run ? n + t.usage.input + t.usage.output : n), 0)
  }
  signal(id: string): AbortSignal {
    return this.items.get(id)!.abort.signal
  }
  /** Resolves at once unless the agent is paused. */
  async gate(id: string): Promise<void> {
    const t = this.items.get(id)
    while (t && t.info.status === 'paused' && !t.abort.signal.aborted) await new Promise<void>(r => t.wake.push(r))
  }
  pause(id: string): void {
    if (this.items.get(id)?.info.status === 'running') this.update(id, { status: 'paused' })
  }
  resume(id: string): void {
    const t = this.items.get(id)
    if (t?.info.status !== 'paused') return
    this.update(id, { status: 'running' })
    for (const w of t.wake.splice(0)) w()
  }
  stop(id: string): void {
    const t = this.items.get(id)
    if (!t || t.info.endedAt) return
    t.abort.abort()
    for (const w of t.wake.splice(0)) w()
    if (t.info.status === 'queued') this.update(id, { status: 'stopped', endedAt: Date.now() })
  }
}

/** Limits how many jobs run at once; the rest wait in order. */
export class Semaphore {
  private free: number
  private readonly waiting: (() => void)[] = []
  constructor(n: number) {
    this.free = n
  }
  async use<T>(f: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--
    else await new Promise<void>(r => this.waiting.push(r))
    try {
      return await f()
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.free++
    }
  }
}
