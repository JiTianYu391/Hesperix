import { type AskPermission, MODES, PermissionEngine, type PermissionMode } from '../permission/engine.ts'
import { lowerTo, supercodeEffort } from '../providers/effort.ts'
import type { ProviderError } from '../providers/errors.ts'
import { listModels, type ModelInfo, type ModelList } from '../providers/models.ts'
import { formatModelName } from '../providers/model-name.ts'
import { availableEndpoints, type Endpoint } from '../providers/registry.ts'
import { coreTools, READ_ONLY_TOOLS } from '../tools/index.ts'
import { taskTool } from '../tools/task.ts'
import type { Tool } from '../tools/tool.ts'
import { webSearchTool } from '../tools/web-search.ts'
import { Agent, type Target } from './agent.ts'
import { type Config, loadConfig, type ModelRef, refKey, updateConfig } from './config.ts'
import type { AgentEvent, TurnResult } from './events.ts'
import { L } from './i18n.ts'
import { EXPLORE_PROMPT, environment, GENERAL_PROMPT, MODE_NOTES, systemPrompt } from './prompt.ts'
import { listSessions, loadSession, type LoadedSession, SessionStore } from './session.ts'
import { runSubAgent, type SubAgentHost } from './subagent.ts'
import { Semaphore, TaskRegistry } from './tasks.ts'
import type { UserMessage } from './types.ts'
import { findWorkspace, type Workspace } from './workspace.ts'

export interface RuntimeOptions {
  cwd: string
  mode?: PermissionMode
  /** Extra allow rules from the command line. */
  allow?: string[]
  ask: AskPermission | null
  emit(e: AgentEvent): void
}

export class ModelGone extends Error {
  readonly ref: ModelRef
  constructor(ref: ModelRef) {
    super(L(`模型 ${ref.id} 已不在 ${ref.provider} 的列表里，请重新选择`, `The model ${ref.id} is no longer offered by ${ref.provider}; choose another one`))
    this.ref = ref
  }
}

export interface Selected {
  ref: ModelRef
  endpoint: Endpoint
  info: ModelInfo
}

/** One running program: settings, model, permissions, tools and the main agent. Front ends drive this. */
export class Runtime {
  readonly ws: Workspace
  readonly permissions: PermissionEngine
  readonly tasks = new TaskRegistry()
  readonly o: RuntimeOptions
  config: Config
  selected: Selected | undefined
  /** Level chosen by the user: undefined = vendor default, 'off' = no thinking. */
  effort: string | undefined
  supercode = false
  private once = false
  agent!: Agent
  store!: SessionStore
  private readonly slots = new Semaphore(6)
  private lastMode: PermissionMode
  private readonly search: Tool
  private readonly task: Tool

  constructor(o: RuntimeOptions) {
    this.o = o
    this.config = loadConfig()
    this.ws = findWorkspace(o.cwd)
    this.permissions = new PermissionEngine({ root: this.ws.root, cwd: this.ws.cwd, mode: o.mode ?? 'default' })
    this.permissions.addRules(this.config.permissions ?? {}, L('用户配置', 'user settings'), this.ws.root)
    this.permissions.addRules({ allow: o.allow ?? [] }, '--allow', this.ws.root)
    this.lastMode = 'default'
    this.search = webSearchTool({
      config: () => this.config,
      target: () => this.selected && { endpoint: this.selected.endpoint, model: this.selected.ref.id },
      exaNotice: () => {
        if (this.config.search?.exaNoticeShown) return
        o.emit({ type: 'notice', level: 'info', text: L('没有配置搜索服务，搜索词会发给 Exa（exa.ai）的免费接口。可用 /config 换成自己的搜索 key 或关闭。', 'No search service is configured, so queries go to the free endpoint of Exa (exa.ai). Use /config to set your own search key or switch it off.') })
        this.config = updateConfig(c => void (c.search = { ...c.search, exaNoticeShown: true }))
      },
    })
    this.task = taskTool({
      types: () => this.agentTypes(),
      emit: (id, name, event) => o.emit({ type: 'agent', id, name, event }),
      spawn: (type, name, prompt, signal, onEvent) => this.spawn(type, name, prompt, signal, onEvent),
    })
    this.newSession()
  }

  // --- Models -------------------------------------------------------------

  endpoints(): Endpoint[] {
    return availableEndpoints(this.config)
  }
  listModels(e: Endpoint, force = false): Promise<ModelList> {
    return listModels(e, this.config, { force })
  }

  /** Loads the remembered (or given) model. Throws ModelGone when the vendor dropped it. */
  async selectModel(ref: ModelRef, o: { remember?: boolean } = {}): Promise<{ notice?: string }> {
    const endpoint = this.endpoints().find(e => e.id === ref.provider)
    if (!endpoint) throw new Error(L(`供应商 ${ref.provider} 没有配置或没有可用的 key`, `Provider ${ref.provider} is not configured or has no key`))
    let info: ModelInfo | undefined
    try {
      const list = await this.listModels(endpoint)
      info = list.models.find(m => m.id === ref.id)
      if (!info && list.origin === 'api' && !list.stale) {
        // The cache may simply be older than the model.
        info = (await this.listModels(endpoint, true)).models.find(m => m.id === ref.id)
        if (!info) throw new ModelGone(ref)
      }
    } catch (e) {
      if (e instanceof ModelGone || (e as ProviderError).kind === 'auth') throw e
    }
    info ??= { id: ref.id, label: this.config.aliases[refKey(ref)] ?? formatModelName(ref.id), chat: true }
    const before = this.selected && this.effort
    const same = this.selected && refKey(this.selected.ref) === refKey(ref)
    this.selected = { ref, endpoint, info }
    let notice: string | undefined
    if (!same) {
      const saved = this.config.effort[refKey(ref)]
      const want = saved ?? before
      if (want === undefined || (want === 'off' && info.effort?.canDisable)) this.effort = want
      else {
        const got = lowerTo(info.effort, want)
        this.effort = got
        if (got !== want && want !== 'off') notice = L(`${info.label} 不支持 ${want}，思考强度改为 ${got ?? '默认'}`, `${info.label} has no ${want} level; effort is now ${got ?? 'default'}`)
      }
    }
    this.store.set({ model: ref })
    if (o.remember !== false) this.config = updateConfig(c => void (c.model = ref))
    return notice ? { notice } : {}
  }

  setEffort(level: string | undefined, o: { remember?: boolean } = {}): void {
    this.supercode = false
    this.effort = level
    const s = this.selected
    if (!s) return
    this.store.set({ effort: level ?? null })
    if (o.remember !== false)
      this.config = updateConfig(c => {
        if (level === undefined) delete c.effort[refKey(s.ref)]
        else c.effort[refKey(s.ref)] = level
      })
  }

  /** The level that is really sent. The word "supercode" never leaves the program. */
  effectiveEffort(): string | undefined {
    return this.orchestrating ? supercodeEffort(this.selected?.info.effort) : this.effort
  }

  target(): Target {
    if (!this.selected) throw new Error(L('还没有选择模型', 'No model is selected'))
    return { endpoint: this.selected.endpoint, model: this.selected.info, effort: this.effectiveEffort() }
  }

  // --- Permissions --------------------------------------------------------

  cycleMode(): PermissionMode {
    this.permissions.mode = MODES[(MODES.indexOf(this.permissions.mode) + 1) % MODES.length]!
    return this.permissions.mode
  }

  // --- Agents and tools ---------------------------------------------------

  tools(): Tool[] {
    return [...coreTools, ...(this.config.search?.provider === 'off' ? [] : [this.search]), this.task]
  }
  readOnlyTools(): Tool[] {
    return this.tools().filter(t => READ_ONLY_TOOLS.has(t.name))
  }
  agentTypes(): { name: string; description: string }[] {
    return [
      { name: 'explore', description: 'read-only; finds things in the code and answers questions about it' },
      { name: 'general', description: 'can change files and run commands; carries out a self-contained task' },
    ]
  }
  subAgentHost(): SubAgentHost {
    return { cwd: this.ws.cwd, root: this.ws.root, target: () => this.target(), permissions: this.permissions, ask: this.o.ask, tasks: this.tasks }
  }
  private spawn(type: string, name: string, prompt: string, signal: AbortSignal, onEvent: (e: AgentEvent) => void): Promise<TurnResult> {
    const explore = type === 'explore'
    const info = this.tasks.create({ name, prompt })
    return this.slots.use(() =>
      runSubAgent(
        this.subAgentHost(),
        {
          name, prompt, signal, onEvent,
          system: `${explore ? EXPLORE_PROMPT : GENERAL_PROMPT}\n\n${environment(this.promptContext())}`,
          tools: explore ? this.readOnlyTools() : this.tools().filter(t => t !== this.task && t.name !== 'todo'),
          ...(explore ? { mode: 'plan' as const } : {}),
        },
        info.id,
      ),
    )
  }

  private promptContext() {
    return { ...this.ws }
  }

  // --- Sessions -----------------------------------------------------------

  newSession(from?: LoadedSession): void {
    this.store = new SessionStore(this.ws.root, this.ws.cwd, from)
    this.agent = new Agent({
      cwd: this.ws.cwd,
      root: this.ws.root,
      target: () => this.target(),
      tools: () => this.tools(),
      system: systemPrompt(this.promptContext()),
      permissions: this.permissions,
      ask: this.o.ask,
      emit: e => this.o.emit(e),
      store: this.store,
      autoCompact: this.config.autoCompact !== false,
      notes: () => this.notes(),
    })
    this.lastMode = 'default'
    if (from) this.agent.load(from.messages)
    if (this.selected) this.store.set({ model: this.selected.ref })
  }
  sessions() {
    return listSessions(this.ws.root)
  }
  resume(file: string): LoadedSession {
    const s = loadSession(file)
    this.newSession(s)
    return s
  }

  /** Told to the model once, with the next message, so the system prompt can stay unchanged. */
  private notes(): string[] {
    const out: string[] = []
    if (this.permissions.mode !== this.lastMode) out.push(MODE_NOTES[this.permissions.mode])
    this.lastMode = this.permissions.mode
    return out
  }

  /** Lasts for this session only; the chosen level comes back when it is switched off. */
  setSupercode(on: boolean): void {
    this.supercode = on
  }

  /** `supercodeOnce` turns the mode on for this message alone. */
  async run(m: UserMessage, signal: AbortSignal, o: { supercodeOnce?: boolean } = {}): Promise<TurnResult> {
    this.once = !!o.supercodeOnce && !this.supercode
    try {
      return await this.agent.run(m, signal)
    } finally {
      this.once = false
    }
  }
  /** Whether the running turn may orchestrate. */
  get orchestrating(): boolean {
    return this.supercode || this.once
  }
}
