import { type AskPermission, MODES, PermissionEngine, type PermissionMode, suggestRule } from '../permission/engine.ts'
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
import type { AgentDef } from '../compat/agents.ts'
import type { CommandDef } from '../compat/commands.ts'
import type { Ecosystem } from '../compat/ecosystem.ts'
import type { Trust } from '../compat/trust.ts'
import type { Hook, Hooks } from '../hooks/index.ts'
import type { ServerConfig, ServerSpec } from '../mcp/config.ts'
import type { McpManager } from '../mcp/manager.ts'
import { parseRule, type Rule } from '../permission/rules.ts'
import type { Skill } from '../skills/index.ts'
import { SUPERCODE_OFF, SUPERCODE_ON, TEAM_PROMPT } from '../supercode/prompts.ts'
import type { Job, Run, Worker } from '../supercode/run.ts'
import { orchestrateTool, verdictTool } from '../supercode/tool.ts'
import path from 'node:path'
import { findShell, plain, run } from '../tools/process.ts'
import { clip } from '../tools/tool.ts'
import { Ledger, money, PrefixGate, ratesFor } from './cache.ts'
import { outputsDir } from './outputs.ts'
import { mentionsOf, withMentions } from './mentions.ts'
import { L } from './i18n.ts'
import { EXPLORE_PROMPT, environment, situation, today, platformNote, projectInstructions, GENERAL_PROMPT, mcpNote, MODE_NOTES, systemPrompt } from './prompt.ts'
import { listSessions, loadSession, type LoadedSession, SessionStore } from './session.ts'
import { runSubAgent, startSubAgent, type SubAgentHost } from './subagent.ts'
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

/** One thing from the project that would run by itself. */
export interface TrustItem {
  kind: 'mcp' | 'hook'
  name: string
  /** Everything the user has to see: the full command, variables, headers. */
  detail: string
  source: string
}
export interface PrepareOptions {
  /** MCP servers handed over by the program that started us. */
  servers?: { name: string; spec: ServerSpec }[]
  /** Accept the project's servers, hooks and rules without asking, for this run only. */
  trustProject?: boolean
  confirm?: {
    trust(root: string, items: TrustItem[], rules: string[]): Promise<boolean>
    item(i: TrustItem): Promise<boolean>
  }
}
/** A slash command that comes from files or servers. */
export interface CustomCommand {
  name: string
  description: string
  args?: string
  kind: 'command' | 'skill' | 'prompt'
}

const MCP_WAIT_MS = 8000
const WRITERS = new Set(['write', 'edit', 'multi_edit', 'delete'])
/** Tools that belong to the main conversation. Sub-agents do not start further agents. */
const MAIN_ONLY = new Set(['task', 'orchestrate', 'todo', 'skill'])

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
  readonly ledger = new Ledger()
  private readonly gatePrefix = new PrefixGate()
  /** Date the model was last told, with the state of the repository. */
  private lastDay = ''
  readonly o: RuntimeOptions
  config: Config
  selected: Selected | undefined
  /** Level chosen by the user: undefined = vendor default, 'off' = no thinking. */
  effort: string | undefined
  supercode = false
  private once = false
  agent!: Agent
  store!: SessionStore
  private readonly slots: Semaphore
  private readonly orchestrate: Tool
  private readonly runs = new Set<Run>()
  /** What the model was last told about the mode. */
  private lastSuper: 'on' | 'once' | 'off' = 'off'
  private lastMode: PermissionMode
  private readonly search: Tool
  private readonly task: Tool
  eco: Ecosystem | undefined
  mcp: McpManager | undefined
  hooks: Hooks | undefined
  trust: Trust | undefined
  trusted = false
  /** Things that were found but may not run. */
  readonly skipped: TrustItem[] = []
  private parts: { skills: typeof import('../skills/index.ts'); mcp: typeof import('../mcp/tools.ts'); template: typeof import('../compat/template.ts'); md: typeof import('../compat/markdown-file.ts'); instructions: typeof import('../compat/instructions.ts') } | undefined
  /** The tools of this conversation. Fixed with the first message, because every change voids the vendor's cache. */
  private toolset: Tool[] | undefined
  /** MCP tools the model has been told about. */
  private told = new Set<string>()
  private sessionSource: 'startup' | 'resume' | 'clear' | 'compact' | null = 'startup'
  private pendingNotes: string[] = []
  /** Rules of skills used in the current turn. */
  private skillRules: Rule[] = []

  constructor(o: RuntimeOptions) {
    this.o = o
    this.config = loadConfig()
    this.ws = findWorkspace(o.cwd)
    this.slots = new Semaphore(this.teamLimits().concurrency)
    this.permissions = new PermissionEngine({ root: this.ws.root, cwd: this.ws.cwd, mode: o.mode ?? 'default' })
    this.permissions.addRules(this.config.permissions ?? {}, L('用户配置', 'user settings'), this.ws.root)
    this.permissions.addRules({ allow: o.allow ?? [] }, '--allow', this.ws.root)
    this.permissions.readRoots.push(outputsDir(this.ws.root))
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
    this.orchestrate = this.makeOrchestrate()
    this.tasks.subscribe(() => {
      for (const r of this.runs) r.spentMore()
    })
    this.newSession(undefined, 'startup')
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

  /** What switching the model or the level costs while the vendor still holds this conversation in its cache. */
  switchCost(to?: ModelInfo): string | undefined {
    const { cache, contextReported: tokens } = this.agent
    const s = this.selected
    const n = cache.newest
    if (!s || !n || !tokens || tokens < 4000 || !cache.lastAt || !(n.cacheRead || n.cacheWrite)) return undefined
    if (Date.now() - cache.lastAt > (s.endpoint.adapter.cacheMinutes ?? 5) * 60_000) return undefined
    const from = s.info.price && ratesFor(s.info.price, tokens)
    const next = to ? to.price && ratesFor(to.price, tokens) : from
    const extra = from && next ? (tokens * (Math.max(next.input, next.write) - from.read)) / 1e6 : undefined
    const k = `${Math.round(tokens / 1000)}k`
    return L(`缓存还热：切换后约 ${k} tokens 要按未命中重算${extra && extra > 0 ? `，约多花 ${money(extra)}` : ''}`, `The cache is still warm: after a switch about ${k} tokens are computed again${extra && extra > 0 ? `, roughly ${money(extra)} extra` : ''}`)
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

  // --- Files and servers of other agents ----------------------------------

  /** Loads skills, hooks, servers and the rest. Until then the program works without them. */
  async prepare(o: PrepareOptions = {}): Promise<void> {
    const [{ loadEcosystem }, { loadPlugins }, { Report }, { Trust }, { Hooks }, { describeServer }, { McpManager }, skills, mcp, template, md, instructions, toolNames] = await Promise.all([
      import('../compat/ecosystem.ts'), import('../hooks/plugins.ts'), import('../compat/sources.ts'), import('../compat/trust.ts'), import('../hooks/index.ts'), import('../mcp/config.ts'), import('../mcp/manager.ts'),
      import('../skills/index.ts'), import('../mcp/tools.ts'), import('../compat/template.ts'), import('../compat/markdown-file.ts'), import('../compat/instructions.ts'), import('../compat/tool-names.ts'),
    ])
    this.parts = { skills, mcp, template, md, instructions }
    this.toolNames = toolNames.names
    const report = new Report()
    const eco = loadEcosystem(this.ws, this.config, report, loadPlugins(report))
    for (const s of o.servers ?? []) {
      const c: ServerConfig = { ...s, scope: 'user', source: L('编辑器', 'the editor'), key: `editor:${s.name}` }
      const i = eco.servers.findIndex(x => x.name === s.name)
      if (i < 0) eco.servers.push(c)
      else eco.servers[i] = c
    }
    const trust = new Trust(this.ws.root)
    this.showServer = describeServer
    const items = [...eco.servers.filter(c => c.scope === 'project').map(c => ({ item: this.describe(c), key: c.key })), ...eco.hooks.filter(h => h.scope === 'project').map(h => ({ item: this.describe(h), key: h.key }))]
    const rules = eco.settings.filter(s => s.scope === 'project').flatMap(s => s.permissions.allow)
    let trusted = o.trustProject === true || trust.trusted
    if (!trusted && o.confirm && (await o.confirm.trust(this.ws.root, items.map(i => i.item), rules))) {
      trust.trust()
      trusted = true
    }
    this.trust = trust
    this.trusted = trusted
    const mayRun = new Map<string, boolean>()
    for (const { item, key } of items) {
      if (mayRun.has(key)) continue
      let ok = trusted && (o.trustProject === true || trust.decision(key) === true)
      if (!ok && trusted && o.confirm && trust.decision(key) === undefined) trust.decide(key, (ok = await o.confirm.item(item)))
      mayRun.set(key, ok)
      if (!ok) this.skipped.push(item)
    }
    for (const s of eco.settings) {
      const p = s.permissions
      // Rules that restrict are always welcome.
      this.permissions.addRules(s.scope === 'user' || trusted ? p : { ask: p.ask, deny: p.deny }, s.file, s.base)
      if (s.scope === 'project' && !trusted && p.allow.length) report.warn(s.file, `${p.allow.length} allow rules are not applied, because this project is not trusted`)
    }
    for (const i of this.permissions.ignored) report.warn(i.source, `rule ignored: ${i.text}`)
    for (const s of eco.skills.values()) this.permissions.readRoots.push(s.dir)
    const offHooks = new Set(this.config.disabledHooks)
    for (const h of eco.hooks) h.on = !offHooks.has(h.key) && (h.scope !== 'project' || mayRun.get(h.key) === true)
    this.hooks = new Hooks(eco.hooks, {
      cwd: this.ws.cwd, root: this.ws.root, session: () => this.store, mode: () => this.permissions.mode,
      notice: (level, text) => this.o.emit({ type: 'notice', level, text }),
      access: (name, input) => {
        const t = this.tools().find(x => x.name === name)
        try {
          return t?.access(t.parse(input), this.ws)
        } catch {
          return undefined
        }
      },
    })
    this.eco = eco
    if (eco.servers.length) {
      const m = (this.mcp = new McpManager(this.ws))
      const off = new Set(this.config.disabledMcp)
      for (const c of eco.servers) m.add(c, off.has(c.name) ? 'off' : c.scope !== 'project' || mayRun.get(c.key) ? 'run' : 'waiting')
    }
    this.newSession(undefined, 'startup')
  }

  /** Trusts the project later on, from a panel. */
  grantTrust(): void {
    if (this.trusted) return
    this.trust?.trust()
    this.trusted = true
    for (const s of this.eco?.settings ?? []) if (s.scope === 'project') this.permissions.addRules({ allow: s.permissions.allow }, s.file, s.base)
  }
  describe(x: Hook | ServerConfig): TrustItem {
    return 'event' in x
      ? { kind: 'hook', name: `${x.event}${x.matcher ? `(${x.matcher})` : ''}`, detail: [x.command, ...(x.args ?? [])].join(' '), source: x.source }
      : { kind: 'mcp', name: x.name, detail: this.showServer!(x.spec), source: x.source }
  }
  private showServer: typeof import('../mcp/config.ts').describeServer | undefined
  /** New settings reach the system prompt only while the conversation is still empty. Returns whether they did. */
  refresh(): boolean {
    if (this.agent.messages.length) return false
    this.newSession(undefined, 'startup')
    return true
  }

  /** Lets a project server or hook run after all, from /mcp or /hooks. */
  async approve(key: string, ok: boolean): Promise<void> {
    this.trust?.decide(key, ok)
    for (const h of this.eco?.hooks ?? []) if (h.key === key) h.on = ok
    const s = this.mcp?.servers.find(x => x.config.key === key)
    if (s) await (ok ? this.mcp!.reconnect(s.config.name) : this.mcp!.disable(s.config.name))
  }

  skills(): Skill[] {
    const off = new Set(this.config.disabledSkills)
    return [...(this.eco?.skills.values() ?? [])].filter(s => !off.has(s.name))
  }
  private skillTool(rules: Rule[]): Tool[] {
    const p = this.parts
    if (!p || !this.eco?.skills.size) return []
    return [p.skills.skillTool({ find: n => this.skills().find(s => s.name === n), names: () => this.skills().filter(s => s.auto).map(s => s.name), activate: (s, args, signal) => this.activate(s, args, rules, signal) })]
  }
  private async activate(s: Skill, args: string, rules: Rule[], signal: AbortSignal): Promise<string> {
    const { template, md, skills } = this.parts!
    const own = this.rulesOf(s, `skill ${s.name}`)
    rules.push(...own)
    const body = template.fillArguments(md.readMarkdown(s.file).body, args, s.args, { CLAUDE_SKILL_DIR: s.dir, ...(s.pluginRoot ? { CLAUDE_PLUGIN_ROOT: s.pluginRoot } : {}), CLAUDE_PROJECT_DIR: this.ws.root, CLAUDE_SESSION_ID: this.store.id })
    return skills.skillText(s, await template.fillCommands(body, c => this.inline(c, own, s.name, signal)))
  }
  /** Only a source the user trusts may bring its own permissions, and rules never outrank a deny. */
  private rulesOf(x: Skill | CommandDef, source: string): Rule[] {
    if (x.scope === 'project' && !this.trusted) return []
    return x.allowedTools.flatMap(t => {
      const r = parseRule(t, 'allow', source, this.ws.root)
      return 'rule' in r ? [r.rule] : []
    })
  }
  /** Runs a command embedded in a skill or command file, under the usual permissions. */
  private async inline(command: string, rules: Rule[], from: string, signal: AbortSignal): Promise<string> {
    const access = { kind: 'command' as const, command }
    const d = this.permissions.check(access, { extraAllow: rules })
    let ok = d.type === 'allow'
    if (d.type === 'ask' && this.o.ask) ok = (await this.o.ask({ tool: 'bash', title: `Bash(${command.split('\n')[0]})`, access, detail: command, reason: L(`写在 ${from} 里的命令`, `This command is part of ${from}`) }, signal)).type !== 'deny'
    if (!ok) return `[not run, no permission: ${command}]`
    const sh = findShell()
    const r = await run(sh.file, [...sh.args, command], { cwd: this.ws.cwd, signal, timeoutMs: 120_000 })
    return clip(plain(r.output).trim(), 30_000) + (r.code ? `\n[exit code ${r.code}]` : '')
  }

  customCommands(): CustomCommand[] {
    const out = new Map<string, CustomCommand>()
    for (const s of this.skills()) if (s.manual) out.set(s.name, { name: s.name, description: s.description, kind: 'skill', ...(s.argumentHint ? { args: s.argumentHint } : {}) })
    for (const c of this.eco?.commands.values() ?? []) if (!out.has(c.name)) out.set(c.name, { name: c.name, description: c.description, kind: 'command', ...(c.argumentHint ? { args: c.argumentHint } : {}) })
    for (const s of this.mcp?.servers ?? []) for (const p of s.prompts) out.set(`mcp__${s.config.name}__${p.name}`, { name: `mcp__${s.config.name}__${p.name}`, description: p.description ?? '', kind: 'prompt', ...(p.arguments?.length ? { args: p.arguments.map(a => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(' ') } : {}) })
    return [...out.values()]
  }

  /** Turns `/name args` into the message for the model, or returns null when there is no such command. */
  async expand(typed: string, signal: AbortSignal = new AbortController().signal): Promise<UserMessage | null> {
    const m = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(typed.trim())
    const c = m && this.customCommands().find(x => x.name === m[1])
    if (!m || !c || !this.parts) return null
    const args = (m[2] ?? '').trim()
    this.skillRules = []
    if (c.kind === 'skill') {
      const text = await this.activate(this.skills().find(s => s.name === c.name)!, args, this.skillRules, signal)
      this.keepRules = true
      return { role: 'user', label: typed, blocks: [{ type: 'text', text: `The user started the skill "${c.name}". Follow it.${args ? ` Their request: ${args}` : ''}\n\n${text}` }] }
    }
    if (c.kind === 'command') {
      const d = this.eco!.commands.get(c.name)!
      const own = this.rulesOf(d, `/${c.name}`)
      this.skillRules.push(...own)
      this.keepRules = true
      const { template } = this.parts
      const text = await template.fillCommands(template.fillArguments(d.body, args, d.args, { CLAUDE_PROJECT_DIR: this.ws.root, ...(d.pluginRoot ? { CLAUDE_PLUGIN_ROOT: d.pluginRoot } : {}) }), x => this.inline(x, own, `/${c.name}`, signal))
      return { ...withMentions(text, this.ws.cwd, f => this.permissions.check({ kind: 'read', paths: [f] }).type === 'allow'), label: typed }
    }
    const s = this.mcp!.servers.find(x => c.name.startsWith(`mcp__${x.config.name}__`))!
    const p = s.prompts.find(x => c.name === `mcp__${s.config.name}__${x.name}`)!
    const values = this.parts.template.splitArgs(args)
    const names = p.arguments ?? []
    const given = Object.fromEntries(names.flatMap((a, i) => (values[i] === undefined ? [] : [[a.name, i === names.length - 1 ? values.slice(i).join(' ') : values[i]!]])))
    const missing = names.filter(a => a.required && given[a.name] === undefined)
    if (missing.length) throw new Error(L(`缺少参数：${missing.map(a => a.name).join('、')}`, `Missing: ${missing.map(a => a.name).join(', ')}`))
    return { role: 'user', label: typed, blocks: [{ type: 'text', text: await this.mcp!.prompt(s.config.name, p.name, given) }] }
  }
  private keepRules = false

  /** A typed message with the files and server resources it mentions. */
  async message(text: string): Promise<UserMessage> {
    const m = withMentions(text, this.ws.cwd)
    for (const ref of mentionsOf(text)) {
      const s = this.mcp?.servers.find(x => ref.startsWith(`${x.config.name}:`))
      if (!s || s.status !== 'ready') continue
      const uri = ref.slice(s.config.name.length + 1)
      const body = await this.mcp!.read(s.config.name, uri).catch((e: Error) => `(could not be read: ${e.message})`)
      m.blocks.push({ type: 'text', hidden: true, text: `<resource server=${JSON.stringify(s.config.name)} uri=${JSON.stringify(uri)}>\n${clip(body, 80_000)}\n</resource>` })
    }
    return m
  }

  async close(): Promise<void> {
    await this.mcp?.close()
  }

  // --- Agents and tools ---------------------------------------------------

  private allMcp(): Tool[] {
    return this.mcp && this.parts ? this.parts.mcp.mcpTools(this.mcp) : []
  }
  private assemble(): Tool[] {
    const mcp = this.allMcp()
    return [
      ...coreTools, ...(this.config.search?.provider === 'off' ? [] : [this.search]), this.task, this.orchestrate, ...this.skillTool(this.skillRulesView),
      ...(this.mcp && this.parts ? [...this.parts.mcp.lookupTools(() => this.allMcp()), ...(this.parts.mcp.fitsDirectly(mcp) ? mcp : [])] : []),
    ]
  }
  /** Lets the skill tool add to the rules of whatever turn is running. */
  private readonly skillRulesView = { push: (...r: Rule[]) => this.skillRules.push(...r) } as unknown as Rule[]

  tools(): Tool[] {
    return this.toolset ?? this.assemble()
  }
  readOnlyTools(): Tool[] {
    return this.tools().filter(t => READ_ONLY_TOOLS.has(t.name))
  }
  agentTypes(): { name: string; description: string }[] {
    return [
      { name: 'explore', description: 'read-only; finds things in the code and answers questions about it' },
      { name: 'general', description: 'can change files and run commands; carries out a self-contained task' },
      ...[...(this.eco?.agents.values() ?? [])].map(a => ({ name: a.name, description: a.description })),
    ]
  }
  subAgentHost(): SubAgentHost {
    return { cwd: this.ws.cwd, root: this.ws.root, target: () => this.target(), permissions: this.permissions, ask: this.o.ask, tasks: this.tasks, cacheKey: () => this.store.id, gatePrefix: this.gatePrefix, spent: (t, u) => this.ledger.add(t.endpoint.id, t.model.id, t.model.price, u), ...(this.hooks ? { hooks: this.hooks } : {}) }
  }
  private async spawn(type: string, name: string, prompt: string, signal: AbortSignal, onEvent: (e: AgentEvent) => void): Promise<TurnResult> {
    const def = this.eco?.agents.get(type)
    const explore = type === 'explore' && !def
    const info = this.tasks.create({ name, prompt })
    const rules: Rule[] = []
    const target = def ? await this.targetOf(def) : undefined
    return this.slots.use(() =>
      runSubAgent(
        { ...this.subAgentHost(), extraAllow: () => rules },
        {
          name, prompt, signal, onEvent, notes: [situation(this.ws)],
          system: `${explore ? EXPLORE_PROMPT : GENERAL_PROMPT}${def ? `\n\n# Your role\n${def.prompt}${this.preload(def)}` : ''}\n\n${environment(this.ws)}${explore ? '' : projectInstructions(this.instructions())}`,
          tools: explore ? [...this.readOnlyTools().filter(t => t.name !== 'skill'), ...this.skillTool(rules)] : this.toolsOf(def, rules),
          ...(explore || def?.plan ? { mode: 'plan' as const } : {}),
          ...(def?.maxTurns ? { maxSteps: def.maxTurns } : {}),
          ...(target ? { target: () => target } : {}),
        },
        info.id,
      ),
    )
  }
  /** Tools of a sub-agent: never the ones that start further agents or belong to the main conversation. */
  private toolsOf(def: AgentDef | undefined, rules: Rule[]): Tool[] {
    const names = this.parts && this.toolNames
    const own = this.tools().filter(t => !MAIN_ONLY.has(t.name))
    // A restricted agent gets MCP tools by name, not the general way to reach all of them.
    const limited = !!def && (!!def.tools || def.disallowed.length > 0)
    const base = limited ? [...own.filter(t => t.name !== 'mcp_search' && t.name !== 'mcp_call'), ...this.allMcp().filter(t => !own.some(x => x.name === t.name))] : own
    return [...base, ...this.skillTool(rules)].filter(
      t => !def || !names || ((!def.tools || def.tools.some(n => names(n, t.name))) && !def.disallowed.some(n => names(n, t.name))),
    )
  }
  private toolNames: typeof import('../compat/tool-names.ts').names | undefined
  private preload(def: AgentDef): string {
    return def.skills.flatMap(n => {
      const s = this.skills().find(x => x.name === n)
      return s ? [`\n\n${this.parts!.skills.skillText(s, this.parts!.md.readMarkdown(s.file).body)}`] : []
    }).join('')
  }
  /** A model named as provider/model in an agent file; anything else means the current one. */
  private async targetOf(def: AgentDef): Promise<Target | undefined> {
    const base = this.target()
    const at = def.model?.indexOf('/') ?? -1
    const endpoint = at > 0 ? this.endpoints().find(e => e.id === def.model!.slice(0, at)) : undefined
    let { model } = base
    if (endpoint) {
      const id = def.model!.slice(at + 1)
      const found = (await this.listModels(endpoint).catch(() => undefined))?.models.find(m => m.id === id)
      if (!found) throw new Error(L(`子 Agent ${def.name} 指定的模型 ${def.model} 不存在`, `The model ${def.model} named by agent ${def.name} does not exist`))
      model = found
    }
    const effort = def.effort && model.effort?.levels.includes(def.effort) ? def.effort : endpoint ? lowerTo(model.effort, base.effort ?? '') : base.effort
    return { endpoint: endpoint ?? base.endpoint, model, effort }
  }

  // --- Orchestration ------------------------------------------------------

  teamLimits(): { concurrency: number; maxAgents: number; tokenBudget?: number } {
    const c = this.config.supercode ?? {}
    const n = (v: number | undefined, d: number) => (v && v > 0 ? Math.floor(v) : d)
    return { concurrency: n(c.concurrency, 6), maxAgents: n(c.maxAgents, 40), ...(c.tokenBudget && c.tokenBudget > 0 ? { tokenBudget: c.tokenBudget } : {}) }
  }
  private makeOrchestrate(): Tool {
    const { root, cwd, isGit } = this.ws
    const approved = new Set<string>()
    const rt = this
    return orchestrateTool({
      root, isGit, sub: path.relative(root, cwd),
      get limits() {
        return rt.teamLimits()
      },
      mode: () => this.permissions.mode,
      agents: () => [...(this.eco?.agents.keys() ?? [])],
      speciality: n => this.eco?.agents.get(n)?.prompt,
      spent: run => this.tasks.spent(run),
      spawn: j => this.teamAgent(j),
      onRun: r => {
        approved.clear()
        this.runs.add(r)
        return () => void this.runs.delete(r)
      },
      unavailable: p => {
        if (!this.orchestrating) return 'orchestrate is only available while the user has supercode switched on. Do the work yourself.'
        const files = p.tasks.flatMap(t => (t.kind === 'change' ? (t.files ?? []) : []))
        if (!files.length) return undefined
        if (this.permissions.mode === 'plan') return 'Plan mode does not allow changes. Present the task graph to the user instead, or orchestrate explore tasks only.'
        const d = this.permissions.check({ kind: 'write', paths: files.map(f => path.resolve(root, f)) })
        if (d.type === 'deny') return `Not permitted: ${d.reason}`
        return d.type === 'ask' && !this.o.ask ? 'Not permitted: file changes need confirmation, and nobody can be asked in this run. It has to be started with --permission-mode accept-edits or an --allow rule for edits.' : undefined
      },
      approve: async (text, signal) => {
        if (!this.o.ask || this.permissions.mode === 'bypass') {
          // Still show the plan when running without confirmations.
          this.o.emit({ type: 'notice', level: 'info', text })
          return { ok: true }
        }
        const a = await this.o.ask({ tool: 'orchestrate', title: L('执行这份多 Agent 计划', 'Run this plan with several agents'), access: { kind: 'agent', name: 'orchestrate' }, detail: text }, signal)
        return a.type === 'deny' ? { ok: false, ...(a.reason ? { reason: a.reason } : {}) } : { ok: true }
      },
      allowMerge: async (title, files, diffs, signal) => {
        const access = { kind: 'write' as const, paths: files.map(f => path.join(root, f)) }
        const d = this.permissions.check(access)
        if (d.type === 'deny') return { ok: false, reason: d.reason }
        if (d.type === 'allow') return { ok: true }
        if (!this.o.ask) return { ok: false, reason: 'it needs confirmation, and nobody can be asked in this run' }
        const always = d.firm ? undefined : suggestRule(access)
        const a = await this.o.ask({ tool: 'merge', title: L(`合并：${title}`, `Merge: ${title}`), access, diffs: await diffs(), ...(d.reason ? { reason: d.reason } : {}), ...(always ? { always } : {}) }, signal)
        if (a.type === 'deny') return { ok: false, reason: a.reason ? `the user declined and says: ${a.reason}` : 'the user declined' }
        if (a.type === 'always' && always) this.permissions.remember(always.rule)
        return { ok: true }
      },
      command: async (command, dir, signal) => {
        const access = { kind: 'command' as const, command }
        const d = this.permissions.check(access)
        let ok = d.type === 'allow' || (d.type === 'ask' && approved.has(command))
        if (!ok && d.type === 'ask' && this.o.ask) {
          const always = d.firm ? undefined : suggestRule(access)
          const a = await this.o.ask({ tool: 'bash', title: `Bash(${command})`, access, detail: command, reason: L('多 Agent 计划里的最终检查', 'A final check of the plan'), ...(always ? { always } : {}) }, signal)
          ok = a.type !== 'deny'
          if (a.type === 'always' && always) this.permissions.remember(always.rule)
        }
        if (!ok) return { ok: false, refused: true, output: d.type === 'deny' ? d.reason : 'Not permitted.' }
        approved.add(command)
        const sh = findShell()
        const r = await run(sh.file, [...sh.args, command], { cwd: dir, signal, timeoutMs: 900_000 })
        return { ok: r.code === 0, output: plain(r.output).trim() + (r.timedOut ? '\n[timed out after 15 minutes]' : r.code ? `\n[exit code ${r.code}]` : '') }
      },
    })
  }

  /**
   * An agent of an orchestration run. System prompt and tool list are the same
   * for all of them; what a role may not do is refused when it is tried.
   */
  private teamAgent(j: Job): Worker {
    const def = j.agent ? this.eco?.agents.get(j.agent) : undefined
    const names = this.toolNames
    const rules: Rule[] = []
    const dir = j.dir
    const cwd = dir ? path.join(dir, path.relative(this.ws.root, this.ws.cwd)) : this.ws.cwd
    const tools = [...this.tools().filter(t => !MAIN_ONLY.has(t.name)), verdictTool(v => j.onVerdict?.(v)), ...this.skillTool(rules)]
    let target: Promise<Target | undefined> | undefined
    let agent: Worker | undefined
    const refuse = (tool: string): string | undefined => {
      if (tool === 'verdict') return j.phase === 'review' ? undefined : 'Only reviewers may call verdict.'
      if (j.phase !== 'work' && WRITERS.has(tool)) return 'Your role does not change files.'
      if (def && names && ((def.tools && !def.tools.some(n => names(n, tool))) || def.disallowed.some(n => names(n, tool)))) return `The agent "${def.name}" may not use ${tool}.`
      return undefined
    }
    return {
      send: async prompt => {
        target ??= def ? this.targetOf(def) : Promise.resolve(undefined)
        const t = await target
        agent ??= startSubAgent(
          { ...this.subAgentHost(), extraAllow: () => rules },
          {
            name: j.name, prompt, run: j.run, phase: j.phase, signal: j.signal, tools, refuse,
            system: `${TEAM_PROMPT}\n\n${platformNote()}${projectInstructions(this.instructions())}`,
            ...(j.phase === 'explore' ? { mode: 'plan' as const } : {}),
            ...(def?.maxTurns ? { maxSteps: def.maxTurns } : {}),
            ...(t ? { target: () => t } : {}),
            ...(dir ? { cwd, root: dir, permissions: this.permissions.at(dir, cwd), ...(this.hooks ? { hooks: this.hooks.at(cwd) } : {}) } : {}),
          },
        )
        return agent.send(prompt)
      },
    }
  }

  private instructions(): string | undefined {
    return (this.eco && this.parts?.instructions.instructionsText(this.eco.instructions)) || undefined
  }
  private promptContext() {
    const skills = this.parts?.skills.catalogue(this.skills())
    const instructions = this.instructions()
    return { ...this.ws, ...(skills ? { skills } : {}), ...(instructions ? { instructions } : {}) }
  }

  // --- Sessions -----------------------------------------------------------

  newSession(from?: LoadedSession, source: 'startup' | 'resume' | 'clear' = from ? 'resume' : 'clear'): void {
    this.toolset = undefined
    this.told.clear()
    this.pendingNotes = []
    this.sessionSource = source
    this.store = new SessionStore(this.ws.root, this.ws.cwd, from)
    this.agent = new Agent({
      cwd: this.ws.cwd,
      root: this.ws.root,
      target: () => this.target(),
      tools: () => this.tools(),
      system: systemPrompt(this.promptContext()),
      permissions: this.permissions,
      ask: this.o.ask,
      emit: e => {
        if (e.type === 'compact_end' && e.ok) this.sessionSource = 'compact'
        this.o.emit(e)
      },
      ...(this.hooks ? { hooks: this.hooks } : {}),
      extraAllow: () => this.skillRules,
      store: this.store,
      autoCompact: this.config.autoCompact !== false,
      notes: restart => this.notes(restart),
      cacheKey: () => this.store.id,
      spent: (t, u) => this.ledger.add(t.endpoint.id, t.model.id, t.model.price, u),
    })
    this.lastMode = 'default'
    this.lastDay = ''
    this.lastSuper = 'off'
    if (from) this.agent.load(from.messages, from.prefix, from.lastAssistantAt)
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
  private notes(restart: boolean): string[] {
    const out: string[] = []
    if (restart) {
      this.lastMode = 'default'
      this.lastSuper = 'off'
      this.lastDay = ''
    }
    if (this.lastDay !== today()) out.push(this.lastDay ? `The date is now ${today()}.` : situation(this.ws))
    this.lastDay = today()
    if (this.permissions.mode !== this.lastMode) out.push(MODE_NOTES[this.permissions.mode])
    this.lastMode = this.permissions.mode
    const now = this.supercode ? 'on' : this.once ? 'once' : 'off'
    if (now !== this.lastSuper || now === 'once') out.push(now === 'off' ? SUPERCODE_OFF : SUPERCODE_ON(now === 'once'))
    this.lastSuper = now
    out.push(...this.pendingNotes.splice(0))
    return out
  }

  /** Fixes the tools with the first message and reports later changes as a note. */
  private async settleTools(): Promise<void> {
    if (!this.mcp) {
      this.toolset ??= this.assemble()
      return
    }
    const first = !this.toolset
    if (first) await this.mcp.settled(MCP_WAIT_MS)
    this.toolset ??= this.assemble()
    const now = this.allMcp()
    const direct = new Set(this.toolset.map(t => t.name))
    if (first) {
      const up = this.mcp.servers.filter(s => s.status === 'ready').map(s => ({ name: s.config.name, ...(s.instructions ? { instructions: s.instructions } : {}) }))
      if (up.length) this.pendingNotes.push(mcpNote(up) + (now.every(t => direct.has(t.name)) ? '' : ` Their ${now.length} tools are not in your tool list: find them with mcp_search and run them with mcp_call.`))
    } else {
      const fresh = now.filter(t => !this.told.has(t.name) && !direct.has(t.name)).map(t => t.name)
      const names = new Set(now.map(t => t.name))
      const gone = [...this.told].filter(n => !names.has(n))
      if (fresh.length) this.pendingNotes.push(`More MCP tools are available now, through mcp_search and mcp_call: ${fresh.slice(0, 30).join(', ')}${fresh.length > 30 ? ', …' : ''}`)
      if (gone.length) this.pendingNotes.push(`These MCP tools are no longer available: ${gone.slice(0, 30).join(', ')}${gone.length > 30 ? ', …' : ''}`)
    }
    this.told = new Set(now.map(t => t.name))
  }

  /** Lasts for this session only; the chosen level comes back when it is switched off. */
  setSupercode(on: boolean): void {
    this.supercode = on
  }

  /** `supercodeOnce` turns the mode on for this message alone. */
  async run(m: UserMessage, signal: AbortSignal, o: { supercodeOnce?: boolean } = {}): Promise<TurnResult> {
    this.once = !!o.supercodeOnce && !this.supercode
    if (!this.keepRules) this.skillRules = []
    this.keepRules = false
    try {
      await this.settleTools()
      if (this.sessionSource && this.hooks) {
        const c = await this.hooks.sessionStart(this.sessionSource, signal)
        if (c.context) this.pendingNotes.push(`Context added by a SessionStart hook the user configured:\n${c.context}`)
      }
      this.sessionSource = null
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
