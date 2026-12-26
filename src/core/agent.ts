import { randomUUID } from 'node:crypto'
import { env } from '../brand.ts'
import type { AskPermission, Decision, PermissionEngine, PermissionMode } from '../permission/engine.ts'
import { suggestRule } from '../permission/engine.ts'
import type { Access, Rule } from '../permission/rules.ts'
import { type ChatRequest, clientFor } from '../providers/client.ts'
import { classifyError, ProviderError } from '../providers/errors.ts'
import type { ModelInfo } from '../providers/models.ts'
import type { Endpoint } from '../providers/registry.ts'
import { type ReadMark, type Tool, type ToolContext, ToolError, type ToolOutput, toolSpec } from '../tools/tool.ts'
import type { AgentEvent, TurnEnd, TurnResult } from './events.ts'
import type { HookRunner } from './hooks.ts'
import { CacheWatch, planPrune, type PrefixGate, printOf, REMOVED, sha, sum } from './cache.ts'
import { L } from './i18n.ts'
import { keepOutput } from './outputs.ts'
import { COMPACT_PROMPT, summaryMessage } from './prompt.ts'
import { scrub } from './scrub.ts'
import { replaceResults, type SessionStore } from './session.ts'
import { type AssistantMessage, type Block, type ImageBlock, type Message, reminder, textOf, type ToolCallBlock, type ToolResultBlock, type ToolSpec, toolCalls, type Usage, type UserMessage } from './types.ts'

export interface Target {
  endpoint: Endpoint
  model: ModelInfo
  /** Level to send; undefined leaves the choice to the vendor. */
  effort?: string | undefined
}

export interface AgentOptions {
  cwd: string
  root: string
  target(): Target
  tools(): Tool[]
  /** Must stay the same during a conversation: changing it voids the vendor's cache and signed thinking. */
  system: string
  permissions: PermissionEngine
  /** Stricter mode for this agent alone. */
  mode?: PermissionMode
  ask: AskPermission | null
  emit(e: AgentEvent): void
  hooks?: HookRunner | undefined
  store?: SessionStore | undefined
  autoCompact?: boolean
  /** Shown in permission questions of sub-agents. */
  name?: string
  /** Stop after this many model calls. */
  maxSteps?: number
  /** Awaited before each model call; lets a panel pause the agent. */
  gate?(): Promise<void>
  /** Notes to send along with the next user message, e.g. a changed permission mode. `restart`: everything said before is gone. */
  notes?(restart: boolean): string[]
  /** Project whose state directory takes long outputs; differs from `root` in a worktree. */
  stateRoot?: string
  /** Refuses calls that do not fit this agent's role; returns the reason. */
  refuse?(tool: string): string | undefined
  /** Rules granted by a skill the user trusts. */
  extraAllow?(): Rule[]
  /** Leads all requests of one session to the same cache. */
  cacheKey?(): string
  /** Shared by agents whose conversations begin the same way. */
  gatePrefix?: PrefixGate
  /** Called with the figures of every request. */
  spent?(t: Target, u: Usage): void
}

const RETRIES = 5
const zero = (): Usage => ({ input: 0, output: 0 })
export const addUsage = (a: Usage, b: Usage | undefined): Usage => (b ? sum(a, b) : a)
const estimate = (m: Message): number => Math.ceil(m.blocks.reduce((n, b) => n + (b.type === 'text' || b.type === 'thinking' || b.type === 'tool_result' ? b.text.length : b.type === 'image' ? 6000 : JSON.stringify(b.input).length), 0) / 3.5)
/** Used when nobody publishes the real size. */
const UNKNOWN_CONTEXT = 64_000

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise(resolve => {
    const done = () => {
      clearTimeout(t)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const t = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    if (signal.aborted) done()
  })

class Interrupted extends Error {
  readonly partial: string
  constructor(partial: string) {
    super('interrupted')
    this.partial = partial
  }
}

export class Agent {
  readonly o: AgentOptions
  private readonly conversationId = randomUUID()
  messages: Message[] = []
  /** Tokens spent in this conversation. */
  total: Usage = zero()
  running = false
  private lastUsed = 0
  /** Index of the first message not covered by `lastUsed`. */
  private counted = 0
  private readonly seen = new Map<string, number>()
  private readonly reads = new Map<string, ReadMark[]>()
  readonly cache = new CacheWatch()
  // Bounded in-memory diagnostics. Do not persist prompts, response bodies or URLs.
  readonly failures: { kind: string; status?: number; elapsed: number; attempt: number }[] = []
  /** Fingerprint of system prompt and tools the stored history was made with. */
  private prefix: string | undefined
  private resumed = false
  private resumedAt: number | undefined
  private readonly queue: UserMessage[] = []
  private repeat = { key: '', n: 0 }

  constructor(o: AgentOptions) {
    this.o = o
  }

  /** Tokens in the context: what the vendor counted, plus an estimate for what was added since. */
  get contextUsed(): number {
    return this.lastUsed + this.messages.slice(this.counted).reduce((n, m) => n + estimate(m), 0)
  }
  /** Real count from the vendor, or undefined before the first reply. */
  get contextReported(): number | undefined {
    return this.lastUsed || undefined
  }

  load(messages: Message[], prefix?: string, lastAssistantAt?: number): void {
    this.resumedAt = lastAssistantAt
    this.messages = messages
    this.reads.clear()
    this.cache.expectMiss()
    this.prefix = prefix
    this.resumed = messages.length > 0
    this.lastUsed = 0
    this.counted = 0
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!
      if (m.role === 'assistant' && m.usage) {
        this.lastUsed = m.usage.input + m.usage.output
        this.counted = i + 1
        break
      }
    }
  }
  clear(): void {
    this.load([])
    this.seen.clear()
  }

  /** Hands a message to a running turn; it is delivered with the next model call. */
  steer(m: UserMessage): void {
    this.queue.push(m)
  }
  takeQueued(): UserMessage[] {
    return this.queue.splice(0)
  }

  private push(m: Message): void {
    this.messages.push(m)
    this.o.store?.message(m)
  }

  async run(input: UserMessage, signal: AbortSignal): Promise<TurnResult> {
    if (this.running) throw new Error('The agent is already working')
    this.running = true
    const turn = new AbortController()
    signal = AbortSignal.any([signal, turn.signal])
    const t0 = Date.now()
    let usage = zero()
    let steps = 0
    let text = ''
    this.repeat = { key: '', n: 0 }
    const finish = (reason: TurnEnd, error?: ProviderError): TurnResult => {
      const result: TurnResult = { reason, text, ms: Date.now() - t0, usage, steps, ...(error ? { error } : {}) }
      this.o.store?.turn(result.ms)
      this.o.emit({ type: 'turn_end', result })
      return result
    }
    try {
      const notes = (this.o.notes?.(false) ?? []).map(reminder)
      if (this.o.hooks) {
        const h = await this.o.hooks.userPromptSubmit(textOf(input), signal)
        if (h.block !== undefined) {
          this.o.emit({ type: 'notice', level: 'warn', text: L(`hook 拦截了这条消息：${h.block}`, `A hook blocked this message: ${h.block}`) })
          return finish('declined')
        }
        if (h.context) notes.push(reminder(`Context added by a hook the user configured:\n${h.context}`))
      }
      const message: UserMessage = notes.length ? { ...input, blocks: [...input.blocks, ...notes] } : input
      this.o.emit({ type: 'turn_start', message })
      this.push(message)
      let cutOff = 0
      let overflow = false
      let stopHooks = 0
      for (;;) {
        this.prune(steps === 0)
        await this.o.gate?.()
        if (signal.aborted) return finish('aborted')
        if (steps >= (this.o.maxSteps ?? Number.POSITIVE_INFINITY)) {
          this.o.emit({ type: 'notice', level: 'warn', text: L(`达到 ${steps} 步上限，已停止`, `Stopped after ${steps} steps, the limit for this agent`) })
          return finish('limit')
        }
        if (this.o.autoCompact !== false && this.messages.length > 2 && this.contextUsed > this.compactAt()) await this.compact(signal, undefined, true)
        let reply: AssistantMessage
        try {
          reply = await this.request(this.messages, signal)
          overflow = false
        } catch (e) {
          if (e instanceof Interrupted) {
            if (e.partial.trim()) {
              text = e.partial
              const m: AssistantMessage = { role: 'assistant', blocks: [{ type: 'text', text: e.partial }], stop: 'aborted' }
              this.push(m)
              this.o.emit({ type: 'assistant', message: m })
            }
            return finish('aborted')
          }
          const err = classifyError(e)
          if (err.kind === 'context' && !overflow && this.messages.length > 1 && (await this.compact(signal, undefined, true))) {
            overflow = true
            continue
          }
          return finish(signal.aborted ? 'aborted' : 'error', err)
        }
        steps++
        usage = addUsage(usage, reply.usage)
        this.total = addUsage(this.total, reply.usage)
        const calls = toolCalls(reply)
        if (reply.stop === 'refusal' && !calls.length) {
          // A refused reply stays out of the history, otherwise the next message is refused as well.
          this.o.emit({ type: 'assistant', message: reply })
          this.o.emit({ type: 'notice', level: 'warn', text: L('模型拒绝了这个请求。换个说法再试，或换一个模型。', 'The model declined this request. Rephrase it or switch models.') })
          return finish('refusal')
        }
        if (reply.blocks.length) {
          this.push(reply)
          this.o.emit({ type: 'assistant', message: reply })
          if (reply.usage) {
            this.lastUsed = reply.usage.input + reply.usage.output
            this.counted = this.messages.length
          }
        }
        text = textOf(reply) || text
        if (reply.stop === 'pause' && !calls.length) continue
        if (calls.length) {
          const r = reply.stop === 'max_tokens' ? this.cutCalls(calls) : await this.execute(calls, signal)
          const queued = this.takeQueued()
          this.push({ role: 'user', origin: 'reminder', blocks: [...r.results, ...r.images, ...r.notes.map(reminder)] })
          for (const m of queued) {
            this.push(m)
            this.o.emit({ type: 'steer', message: m })
          }
          if (signal.aborted) return finish('aborted')
          if (r.stop) return finish(r.stop)
          if (reply.stop === 'max_tokens' && ++cutOff >= 3) {
            this.o.emit({ type: 'notice', level: 'warn', text: L('模型的回复连续被长度上限截断，已停止', 'Replies keep hitting the output limit; stopped') })
            return finish('limit')
          }
          continue
        }
        if (reply.stop === 'max_tokens') {
          if (++cutOff < 3) {
            this.push({ role: 'user', origin: 'reminder', blocks: [reminder('Your reply was cut off by the output limit. Continue exactly where it stopped, without repeating anything.')] })
            continue
          }
          this.o.emit({ type: 'notice', level: 'warn', text: L('回复达到输出长度上限', 'The reply hit the output limit') })
          return finish('limit')
        }
        const queued = this.takeQueued()
        if (queued.length) {
          for (const m of queued) {
            this.push(m)
            this.o.emit({ type: 'steer', message: m })
          }
          continue
        }
        if (this.o.hooks) {
          const h = await this.o.hooks.stop(text, stopHooks > 0, signal)
          // A hook that never lets go would keep the agent running for good.
          if (h.continue && !signal.aborted && ++stopHooks <= 8) {
            this.push({ role: 'user', origin: 'reminder', blocks: [reminder(`A hook the user configured asks you to continue:\n${h.continue}`)] })
            continue
          }
        }
        if (!reply.blocks.length) this.o.emit({ type: 'notice', level: 'warn', text: L('模型返回了空回复', 'The model returned an empty reply') })
        return finish('done')
      }
    } finally {
      turn.abort()
      this.running = false
    }
  }

  private compactAt(): number {
    const c = this.o.target().model.context ?? UNKNOWN_CONTEXT
    return c > 160_000 ? c - 33_000 : c * 0.8
  }

  /** One model call with retries. Throws Interrupted or ProviderError. */
  private async request(messages: Message[], signal: AbortSignal, quiet = false): Promise<AssistantMessage> {
    const t = this.o.target()
    const client = await clientFor(t.endpoint)
    const tools = this.o.tools().map(toolSpec)
    const minutes = t.endpoint.adapter.cacheMinutes ?? 5
    messages = this.settlePrefix(messages, tools)
    // Share routing across sessions with the same static prompt and tools.
    // Never include conversation text, file paths or provider keys in the wire ID.
    const cacheKey = t.endpoint.adapter.routeByPrefix ? 'hx-' + this.prefix : this.o.cacheKey?.()
    const idleMs = Number(env('IDLE_TIMEOUT_MS')) || (t.endpoint.keyless ? 900_000 : 300_000)
    const base = Number(env('RETRY_BASE_MS')) || 1000
    for (let attempt = 1; ; attempt++) {
      let partial = ''
      let sent = Date.now()
      let started = () => {}
      const idle = new AbortController()
      let timer = setTimeout(() => idle.abort(), idleMs)
      try {
        if (messages.length === 1 && this.o.gatePrefix) started = await this.o.gatePrefix.enter(`${t.endpoint.id}/${t.model.id}/${t.effort ?? ''}/${this.prefix}`, minutes, signal)
        if (!quiet) this.o.emit({ type: 'request', ...(t.effort ? { effort: t.effort } : {}) })
        sent = Date.now()
        const req: ChatRequest = { conversationId: this.conversationId, cwd: this.o.cwd, endpoint: t.endpoint, model: t.model, system: this.o.system, messages, tools, effort: t.effort, signal: AbortSignal.any([signal, idle.signal]), ...(cacheKey ? { cacheKey } : {}) }
        const names = new Map<string, { name: string; chars: number }>()
        for await (const ev of client.stream(req)) {
          clearTimeout(timer)
          timer = setTimeout(() => idle.abort(), idleMs)
          if (ev.type !== 'usage') started()
          if (ev.type === 'done') {
            const u = ev.message.usage
            if (u) {
              this.o.spent?.(t, u)
              const drop = this.cache.record(printOf(req), u, minutes)
              if (drop && !this.o.name) this.o.emit({ type: 'notice', level: 'info', text: drop.text })
            }
            return ev.message
          }
          if (ev.type === 'text') partial += ev.delta
          if (quiet) continue
          if (ev.type === 'tool_start') {
            names.set(ev.id, { name: ev.name, chars: 0 })
            this.o.emit({ type: 'tool_draft', id: ev.id, name: ev.name, chars: 0 })
          } else if (ev.type === 'tool_input') {
            const n = names.get(ev.id)!
            n.chars += ev.delta.length
            this.o.emit({ type: 'tool_draft', id: ev.id, ...n })
          } else this.o.emit(ev)
        }
        throw new ProviderError('interrupted', 'The stream ended without a reply')
      } catch (err) {
        if (signal.aborted) throw new Interrupted(partial)
        const e = idle.signal.aborted ? new ProviderError('interrupted', L(`${Math.round(idleMs / 1000)} 秒没有收到数据`, `No data for ${Math.round(idleMs / 1000)} s`)) : classifyError(err)
        this.failures.push({ kind: e.kind, status: e.status, elapsed: Date.now() - sent, attempt })
        if (this.failures.length > 6) this.failures.shift()
        const wait = e.retryAfterMs ?? Math.min(30_000, base * 2 ** (attempt - 1)) * (0.8 + Math.random() * 0.4)
        if (!e.retryable || attempt > RETRIES || wait > 120_000) throw e
        this.o.emit({ type: 'retry', error: e, attempt, max: RETRIES, delayMs: wait })
        await sleep(wait, signal)
        if (signal.aborted) throw new Interrupted('')
      } finally {
        clearTimeout(timer)
        started()
      }
    }
  }

  /**
   * Remembers which system prompt and tools the history belongs to. Signed
   * thinking is valid only together with them, so a session resumed under other
   * ones goes on without the old thinking.
   */
  private settlePrefix(messages: Message[], tools: ToolSpec[]): Message[] {
    const hash = sha(this.o.system + JSON.stringify(tools))
    if (this.resumed && this.prefix && this.prefix !== hash) {
      const bare = new Map(this.messages.map(m => [m, m.role === 'assistant' && m.raw ? (({ raw: _, ...rest }) => rest)(m) : m]))
      this.messages = this.messages.map(m => bare.get(m)!)
      messages = messages.map(m => bare.get(m) ?? m)
    }
    this.resumed = false
    this.resumedAt = undefined
    if (this.prefix !== hash) this.o.store?.prefix(hash)
    this.prefix = hash
    return messages
  }

  /** Takes old tool results out of the history when that costs less than keeping them. */
  private prune(turnStart: boolean): void {
    const t = this.o.target()
    const last = this.resumed ? this.resumedAt : this.cache.lastAt
    const cold = turnStart && last !== undefined && Date.now() - last > (t.endpoint.adapter.cacheMinutes ?? 5) * 60_000
    // Preserve a recent session's first replay and providers' cheap cached prefixes.
    // Under context pressure, still try pruning before a full compaction.
    if (!cold && (this.resumed || t.endpoint.adapter.preservePrefix) && this.contextUsed < this.compactAt()) return
    // What has run for long tends to go on for as long again.
    const plan = planPrune(this.messages, { price: t.model.price, further: Math.min(60, Math.max(3, this.cache.requests)), cold })
    if (!plan) return
    const texts: Record<string, string> = {}
    for (const m of this.messages)
      for (const b of m.blocks) {
        if (b.type !== 'tool_result' || !plan.ids.includes(b.id)) continue
        const file = b.name === 'read' ? undefined : keepOutput(this.o.stateRoot ?? this.o.root, b.id, b.text)
        texts[b.id] = `${REMOVED} ${b.name === 'read' ? 'Read the file again if you need it.' : file ? `Its full text is in ${file}.` : 'Run the call again if you need it.'}]`
      }
    this.messages = replaceResults(this.messages, texts)
    this.o.store?.prune(texts)
    for (const [f, marks] of this.reads) this.reads.set(f, marks.filter(r => texts[r.id] === undefined))
    this.lastUsed = Math.max(0, this.lastUsed - plan.removed)
    this.cache.expectMiss()
  }

  /** Replaces the conversation with a summary written by the model. */
  async compact(signal: AbortSignal, focus?: string, auto = false): Promise<boolean> {
    if (!this.messages.length) return false
    this.o.emit({ type: 'compact_start', auto })
    const ask: UserMessage = { role: 'user', origin: 'reminder', blocks: [reminder(COMPACT_PROMPT + (focus ? `\n\nThe user wants the summary to focus on: ${focus}` : ''))] }
    let summary = ''
    try {
      let r: AssistantMessage
      try {
        r = await this.request([...this.messages, ask], signal, true)
      } catch (e) {
        if (e instanceof Interrupted || classifyError(e).kind !== 'context') throw e
        // The conversation itself no longer fits: summarise a shortened transcript instead.
        r = await this.request([{ role: 'user', blocks: [{ type: 'text', text: `${this.transcript()}\n\n${COMPACT_PROMPT}` }] }], signal, true)
      }
      this.total = addUsage(this.total, r.usage)
      summary = textOf(r).trim()
    } catch (e) {
      if (!(e instanceof Interrupted)) this.o.emit({ type: 'notice', level: 'error', text: L(`压缩失败：${classifyError(e).message}`, `Could not compact: ${classifyError(e).message}`) })
    }
    if (!summary) {
      this.o.emit({ type: 'compact_end', ok: false })
      return false
    }
    const last = this.messages.findLast(m => m.role === 'user' && (m.origin ?? 'user') === 'user')
    const next = summaryMessage(summary, last ? textOf(last) : '', this.running)
    this.clear()
    next.blocks.push(...(this.o.notes?.(true) ?? []).map(reminder))
    this.messages = [next]
    this.cache.expectMiss()
    this.o.store?.compact(this.messages)
    this.o.emit({ type: 'compact_end', ok: true, summary })
    return true
  }

  private transcript(): string {
    const max = (this.o.target().model.context ?? UNKNOWN_CONTEXT) * 1.5
    const parts = this.messages.map(m => {
      const body = m.blocks.map(b => (b.type === 'text' ? b.text : b.type === 'tool_call' ? `[calls ${b.name} ${JSON.stringify(b.input).slice(0, 500)}]` : b.type === 'tool_result' ? `[result of ${b.name}: ${b.text.slice(0, 800)}]` : '')).filter(Boolean).join('\n')
      return `## ${m.role}\n${body}`
    })
    const all = parts.join('\n\n')
    return `Transcript of the conversation so far${all.length > max ? ' (the beginning is missing)' : ''}:\n\n${all.slice(-max)}`
  }

  private cutCalls(calls: ToolCallBlock[]) {
    const results = calls.map(c => this.end(c, { text: 'Not run: your reply was cut off by the output limit before the call was complete. Use smaller calls, e.g. write a long file in several steps.', isError: true }, 0))
    return { results, images: [] as ImageBlock[], notes: [] as string[], stop: undefined }
  }

  private end(c: ToolCallBlock, out: ToolOutput, ms: number): ToolResultBlock {
    const result: ToolResultBlock = { type: 'tool_result', id: c.id, name: c.name, text: scrub(out.text), ...(out.isError ? { isError: true } : {}), ...(out.display ? { display: out.display } : {}) }
    this.o.emit({ type: 'tool_end', id: c.id, result, ms })
    return result
  }

  private async execute(calls: ToolCallBlock[], signal: AbortSignal) {
    const tools = new Map(this.o.tools().map(t => [t.name, t]))
    const results: ToolResultBlock[] = []
    const images: ImageBlock[] = []
    const notes: string[] = []
    let stop: TurnEnd | undefined
    const one = async (asked: ToolCallBlock): Promise<ToolResultBlock> => {
      const t0 = Date.now()
      let c = asked
      let tool = tools.get(c.name)
      let label = tool?.label ?? c.name
      let title = ''
      let input: unknown
      let bad: string | undefined
      if (!tool) bad = `There is no tool named ${c.name}. Available: ${[...tools.keys()].join(', ')}`
      else if (c.invalid !== undefined) bad = `The arguments are not a valid JSON object: ${c.invalid.slice(0, 200)}`
      else {
        try {
          input = tool.parse(c.input)
          const to = tool.resolve?.(input)
          if (to) {
            tool = to.tool
            c = { ...c, name: tool.name, input: to.input }
            label = tool.label
            input = tool.parse(c.input)
          }
          title = tool.title(input)
        } catch (e) {
          bad = (e as Error).message
        }
      }
      if (tool) bad ??= this.o.refuse?.(tool.name)
      this.o.emit({ type: 'tool_start', id: c.id, name: c.name, label, title, input: c.input })
      if (bad !== undefined) return this.end(asked, { text: bad, isError: true }, 0)
      if (signal.aborted || stop) return this.end(asked, { text: signal.aborted ? 'Interrupted by the user before it ran.' : 'Not run, because the user declined an earlier call.', isError: true }, 0)
      try {
        const r = await this.call(tool!, input, c, signal)
        if (r.stop) stop = r.stop
        if (r.note) notes.push(r.note)
        if (r.out.images) {
          if (this.o.target().model.images === false) r.out = { ...r.out, text: 'The current model does not accept images.', isError: true }
          else images.push(...r.out.images)
        }
        return this.end(asked, r.out, Date.now() - t0)
      } catch (e) {
        const text = signal.aborted ? 'Interrupted by the user.' : e instanceof ToolError ? e.message : `${c.name} failed: ${(e as Error).message}`
        return this.end(asked, { text, isError: true }, Date.now() - t0)
      }
    }
    for (let i = 0; i < calls.length; ) {
      let j = i + 1
      if (tools.get(calls[i]!.name)?.parallel) while (j < calls.length && tools.get(calls[j]!.name)?.parallel) j++
      results.push(...(await Promise.all(calls.slice(i, j).map(one))))
      i = j
    }
    const key = JSON.stringify([calls.map(c => [c.name, c.input]), results.map(r => r.text)])
    this.repeat = key === this.repeat.key ? { key, n: this.repeat.n + 1 } : { key, n: 1 }
    if (this.repeat.n >= 6) {
      this.o.emit({ type: 'notice', level: 'warn', text: L('模型在重复同一个操作，已停止', 'The model keeps repeating the same call; stopped') })
      stop ??= 'limit'
    } else if (this.repeat.n >= 3) notes.push(`You have made the same call ${this.repeat.n} times with the same result. Repeating it will not help: try something else, or tell the user what blocks you.`)
    return { results, images, notes, stop }
  }

  private async call(tool: Tool, parsed: unknown, c: ToolCallBlock, signal: AbortSignal): Promise<{ out: ToolOutput; note?: string; stop?: TurnEnd }> {
    const { hooks, permissions, ask, cwd, root } = this.o
    let input = parsed
    let raw = c.input
    let hookSays: 'allow' | 'ask' | undefined
    const notes: string[] = []
    if (hooks) {
      const h = await hooks.preToolUse(tool.name, raw, c.id, signal)
      if (h.deny !== undefined) return { out: { text: `Blocked by a hook the user configured: ${h.deny}`, isError: true } }
      if (h.input) {
        raw = h.input
        input = tool.parse(raw)
      }
      hookSays = h.decision
      if (h.context) notes.push(h.context)
    }
    const where = { cwd, root, seen: this.seen }
    const access: Access = tool.access(input, where)
    let d: Decision = permissions.check(access, { ...(this.o.mode ? { mode: this.o.mode } : {}), extraAllow: this.o.extraAllow?.() ?? [] })
    if (d.type === 'ask' && !d.firm && hookSays === 'allow') d = { type: 'allow' }
    else if (d.type === 'allow' && hookSays === 'ask' && (this.o.mode ?? permissions.mode) !== 'bypass') d = { type: 'ask', firm: true }
    if (d.type === 'deny') return { out: { text: `Not permitted: ${d.reason}`, isError: true } }
    if (d.type === 'ask') {
      // Computed first, so nobody is asked about a change that cannot be made.
      const diffs = tool.preview?.(input, where)
      if (!ask) return { out: { text: `Not permitted: this needs the user's confirmation, and nobody can be asked in this run.${d.reason ? ` (${d.reason})` : ''}`, isError: true } }
      const always = d.firm ? undefined : suggestRule(access)
      const a = await ask({ id: c.id, tool: tool.name, title: `${tool.label}(${tool.title(input)})`, access, ...(access.kind === 'command' ? { detail: access.command } : access.kind === 'tool' ? { detail: JSON.stringify(raw, null, 2) } : {}), ...(diffs ? { diffs } : {}), ...(d.reason ? { reason: d.reason } : {}), ...(always ? { always } : {}), ...(this.o.name ? { agent: this.o.name } : {}) }, signal)
      if (signal.aborted) return { out: { text: 'Interrupted by the user before it ran.', isError: true } }
      if (a.type === 'deny') {
        const why = a.reason?.trim()
        return why ? { out: { text: `The user declined this call and says: ${why}`, isError: true } } : { out: { text: 'The user declined this call. Wait for their instructions.', isError: true }, stop: 'declined' }
      }
      if (a.type === 'always' && always) permissions.remember(always.rule)
    }
    const ctx: ToolContext = { cwd, root, signal, callId: c.id, seen: this.seen, reads: this.reads, keep: text => keepOutput(this.o.stateRoot ?? root, c.id, text), progress: text => this.o.emit({ type: 'tool_progress', id: c.id, text }) }
    let out: ToolOutput
    try {
      out = await tool.run(input, ctx)
    } catch (e) {
      if (!(e instanceof ToolError)) throw e
      out = { text: e.message, isError: true }
    }
    if (hooks && !signal.aborted) {
      const h = await hooks.postToolUse(tool.name, raw, c.id, { text: out.text, isError: !!out.isError, ...(out.display?.kind === 'diff' ? { files: out.display.files } : {}) }, signal)
      if (h.context) notes.push(h.context)
      if (h.stop !== undefined) return { out, stop: 'declined', ...(notes.length ? { note: notes.join('\n') } : {}) }
    }
    return { out, ...(notes.length ? { note: `From a hook the user configured:\n${notes.join('\n')}` } : {}) }
  }
}

/** Blocks for a message that carries text and images. */
export const userBlocks = (text: string, images: ImageBlock[] = []): Block[] => [...(text ? [{ type: 'text' as const, text }] : []), ...images]
