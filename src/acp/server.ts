import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { type AgentContext, agent, type ContentBlock, type InitialSessionConfigOption, type McpServer, methods, ndJsonStream, PROTOCOL_VERSION, RequestError, type SessionConfigOption, type SessionUpdate, type ToolCallContent, type ToolKind } from '@agentclientprotocol/sdk'
import { BRAND } from '../brand.ts'
import { refKey } from '../core/config.ts'
import type { AgentEvent } from '../core/events.ts'
import { L } from '../core/i18n.ts'
import { Runtime } from '../core/runtime.ts'
import type { LoadedSession } from '../core/session.ts'
import { type Block, type FileDiff, type Message, textOf, type ToolDisplay, type UserMessage } from '../core/types.ts'
import type { ServerSpec } from '../mcp/config.ts'
import { MODES, type PermissionAnswer, type PermissionMode, type PermissionRequest } from '../permission/engine.ts'
import { errorAdvice } from '../providers/errors.ts'
import { VERSION } from '../version.ts'

const KINDS: Record<string, ToolKind> = {
  read: 'read', glob: 'search', grep: 'search', write: 'edit', edit: 'edit', multi_edit: 'edit', delete: 'delete', bash: 'execute', git: 'execute',
  web_fetch: 'fetch', web_search: 'fetch', todo: 'think', mcp_search: 'search',
}
const MODE_TEXT = (): Record<PermissionMode, [string, string]> => ({
  default: [L('默认', 'Default'), L('修改文件和执行命令前先询问', 'Asks before files are changed or commands run')],
  bypass: [L('跳过确认', 'Bypass'), L('工具无需确认即可执行', 'Run tools without confirmation')],
  'accept-edits': [L('自动接受修改', 'Accept edits'), L('项目内的文件修改不询问，命令仍然询问', 'Changes files of the project without asking; still asks for commands')],
  plan: [L('计划', 'Plan'), L('只读，先给出计划', 'Read-only; makes a plan first')],
})

/** Our diffs hold hunks, the protocol wants two texts: one entry per hunk. */
export function toDiffs(files: FileDiff[], root: string): ToolCallContent[] {
  return files.flatMap(f => {
    const file = path.resolve(root, f.path)
    const hunks: FileDiff['lines'][] = [[]]
    for (const l of f.lines) {
      if (l.kind === 'gap') hunks.push([])
      else hunks.at(-1)!.push(l)
    }
    const text = (h: FileDiff['lines'], skip: 'add' | 'del') => h.filter(l => l.kind !== skip).map(l => l.text).join('\n')
    return hunks.filter(h => h.length || f.op === 'create').map(h => ({ type: 'diff' as const, path: file, oldText: f.op === 'create' ? null : text(h, 'add'), newText: text(h, 'del') }))
  })
}
const textContent = (text: string): ToolCallContent => ({ type: 'content', content: { type: 'text', text } })
const chunk = (sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk' | 'user_message_chunk', text: string, messageId?: string): SessionUpdate => ({ sessionUpdate, content: { type: 'text', text }, ...(messageId ? { messageId } : {}) })

/** What the editor sends, in our terms. File links stay links: the model reads what it needs. */
export function fromPrompt(prompt: ContentBlock[]): { text: string; extra: Block[] } {
  let text = ''
  const extra: Block[] = []
  const local = (uri: string) => {
    try {
      return uri.startsWith('file:') ? fileURLToPath(uri) : uri
    } catch {
      return uri
    }
  }
  for (const b of prompt) {
    if (b.type === 'text') text += b.text
    else if (b.type === 'resource_link') text += `[${b.name}](${local(b.uri)})`
    else if (b.type === 'image') extra.push({ type: 'image', mediaType: b.mimeType, data: b.data })
    else if (b.type === 'resource') {
      const r = b.resource
      text += `[${path.basename(local(r.uri))}](${local(r.uri)})`
      if ('text' in r) extra.push({ type: 'text', hidden: true, text: `<attachment uri=${JSON.stringify(local(r.uri))}>\n${r.text}\n</attachment>` })
    }
  }
  return { text, extra }
}

const toSpec = (s: McpServer): ServerSpec =>
  'command' in s
    ? { type: 'stdio', command: s.command, args: s.args, env: Object.fromEntries(s.env.map(e => [e.name, e.value])) }
    : { type: s.type, url: s.url, headers: Object.fromEntries(s.headers.map(h => [h.name, h.value])) }

class Session {
  readonly rt: Runtime
  private readonly client: AgentContext
  private running: AbortController | undefined
  private message = 0
  /** Output of running commands, sent a few times per second. */
  private readonly output = new Map<string, string>()
  private timer: NodeJS.Timeout | undefined
  private names = ''
  private warned = false

  constructor(client: AgentContext, cwd: string, mode?: PermissionMode) {
    this.client = client
    this.rt = new Runtime({ cwd, ...(mode ? { mode } : {}), emit: e => this.on(e), ask: (r, s) => this.ask(r, s) })
  }
  get id(): string {
    return this.rt.store.id
  }
  send(update: SessionUpdate): void {
    // A closed connection ends the program elsewhere.
    void this.client.notify(methods.client.session.update, { sessionId: this.id, update }).catch(() => {})
  }

  async open(servers: McpServer[], o: { sessionId?: string; replay?: boolean; config?: InitialSessionConfigOption[] } = {}): Promise<void> {
    await this.rt.prepare({ servers: servers.map(s => ({ name: s.name, spec: toSpec(s) })) })
    let from: LoadedSession | undefined
    if (o.sessionId) {
      const s = this.rt.sessions().find(x => x.id === o.sessionId)
      if (!s) throw RequestError.sessionNotFound(o.sessionId)
      from = this.rt.resume(s.file)
    }
    const ref = from?.model ?? this.rt.config.model
    if (!ref) throw RequestError.authRequired(undefined, L(`还没有配置模型。先在终端里运行 ${BRAND.command}`, `No model is configured. Run ${BRAND.command} in a terminal first`))
    try {
      await this.rt.selectModel(ref, { remember: false })
    } catch (e) {
      // The list of models lets the user pick another one.
      process.stderr.write(`${(e as Error).message}\n`)
    }
    if (from?.effort !== undefined) this.rt.setEffort(from.effort ?? undefined, { remember: false })
    for (const c of o.config ?? []) await this.set(c.configId, c.value)
    if (from && o.replay) this.replay(from)
    this.rt.mcp && (this.rt.mcp.onChange = () => this.commands())
    // Must follow the answer that tells the client the session ID.
    setTimeout(() => this.commands(), 20)
  }

  private replay(s: LoadedSession): void {
    const results = new Map(s.history.flatMap(h => h.message?.blocks ?? []).flatMap(b => (b.type === 'tool_result' ? [[b.id, b] as const] : [])))
    const one = (m: Message) => {
      const id = `m${++this.message}`
      if (m.role === 'user') {
        const text = m.label ?? textOf(m)
        if (m.origin !== 'reminder' && m.origin !== 'summary' && text) this.send(chunk('user_message_chunk', text, id))
        return
      }
      for (const b of m.blocks) {
        if (b.type === 'text' && b.text) this.send(chunk('agent_message_chunk', b.text, id))
        else if (b.type === 'thinking' && b.text) this.send(chunk('agent_thought_chunk', b.text, id))
        else if (b.type === 'tool_call') {
          const r = results.get(b.id)
          this.send({ sessionUpdate: 'tool_call', toolCallId: b.id, title: this.title(b.name, b.input), kind: KINDS[b.name] ?? 'other', status: r?.isError ? 'failed' : 'completed', rawInput: b.input, content: r ? this.content(r.text, r.display) : [] })
        }
      }
    }
    for (const h of s.history) if (h.message) one(h.message)
  }
  private title(name: string, input: Record<string, unknown>): string {
    const v = input.command ?? input.path ?? input.pattern ?? input.query ?? input.url ?? input.name ?? input.args
    return v === undefined ? name : `${name} ${Array.isArray(v) ? v.join(' ') : typeof v === 'object' ? '' : String(v)}`.split('\n')[0]!.slice(0, 200)
  }
  private content(text: string, display?: ToolDisplay): ToolCallContent[] {
    if (display?.kind === 'diff') return toDiffs(display.files, this.rt.ws.root)
    return text ? [textContent(text)] : []
  }

  private on(e: AgentEvent, inner?: { id: string; name: string }): void {
    const id = (x: string) => (inner ? `${inner.id}/${x}` : x)
    switch (e.type) {
      case 'request':
        if (!inner) this.message++
        return
      case 'text':
      case 'thinking':
        // The final answer of a sub-agent is the result of its call.
        if (!inner) this.send(chunk(e.type === 'text' ? 'agent_message_chunk' : 'agent_thought_chunk', e.delta, `m${this.message}`))
        return
      case 'assistant':
        if (!inner && e.message.usage) this.send({ sessionUpdate: 'usage_update', used: e.message.usage.input + e.message.usage.output, size: this.rt.selected?.info.context ?? 0 })
        return
      case 'tool_start': {
        const files = [e.input.path, e.input.file].filter((p): p is string => typeof p === 'string')
        this.send({
          sessionUpdate: 'tool_call', toolCallId: id(e.id), title: `${inner ? `${inner.name}: ` : ''}${e.label}${e.title ? ` ${e.title}` : ''}`, kind: KINDS[e.name] ?? 'other', status: 'in_progress', rawInput: e.input,
          ...(files.length ? { locations: files.map(p => ({ path: path.resolve(this.rt.ws.cwd, p) })) } : {}),
        })
        return
      }
      case 'tool_progress':
        this.output.set(id(e.id), ((this.output.get(id(e.id)) ?? '') + e.text).slice(-20_000))
        this.timer ??= setTimeout(() => this.flush(), 200)
        return
      case 'tool_end': {
        this.output.delete(id(e.id))
        const d = e.result.display
        this.send({ sessionUpdate: 'tool_call_update', toolCallId: id(e.id), status: e.result.isError ? 'failed' : 'completed', content: this.content(e.result.text, d) })
        if (d?.kind === 'todos' && !inner) this.send({ sessionUpdate: 'plan', entries: d.items.map(t => ({ content: t.text, status: t.status, priority: 'medium' as const })) })
        return
      }
      case 'agent':
        return this.on(e.event, { id: id(e.id), name: e.name })
      case 'retry':
        this.send(chunk('agent_thought_chunk', L(`${errorAdvice(e.error).title}，正在重试（${e.attempt}/${e.max}）\n`, `${errorAdvice(e.error).title}; retrying (${e.attempt}/${e.max})\n`)))
        return
      case 'notice':
        this.note(e.text)
        return
      case 'compact_start':
        this.note(L('正在压缩上下文…', 'Compacting the context…'))
        return
    }
  }
  private note(text: string): void {
    this.send(chunk('agent_thought_chunk', `${text}\n`, `n${++this.message}`))
  }
  private flush(): void {
    this.timer = undefined
    for (const [toolCallId, text] of this.output) this.send({ sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress', content: [textContent(text)] })
    this.output.clear()
  }

  private async ask(r: PermissionRequest, signal: AbortSignal): Promise<PermissionAnswer> {
    const text = [r.reason, r.detail].filter(Boolean).join('\n\n')
    const res = await this.client.request(
      methods.client.session.requestPermission,
      {
        sessionId: this.id,
        toolCall: { toolCallId: r.agent || !r.id ? `ask-${++this.message}` : r.id, title: `${r.agent ? `${r.agent}: ` : ''}${r.title}`, kind: KINDS[r.tool] ?? 'other', status: 'pending', content: [...(r.diffs ? toDiffs(r.diffs, this.rt.ws.root) : []), ...(text ? [textContent(text)] : [])] },
        options: [
          { optionId: 'once', name: L('允许这一次', 'Allow once'), kind: 'allow_once' },
          ...(r.always ? [{ optionId: 'always', name: r.always.label, kind: 'allow_always' as const }] : []),
          { optionId: 'deny', name: L('拒绝', 'Reject'), kind: 'reject_once' },
        ],
      },
      { cancellationSignal: signal },
    )
    const o = res.outcome.outcome === 'selected' ? res.outcome.optionId : 'deny'
    return o === 'once' ? { type: 'once' } : o === 'always' && r.always ? { type: 'always' } : { type: 'deny' }
  }

  commands(): void {
    const availableCommands = [
      { name: 'compact', description: L('压缩上下文', 'Summarize the conversation to free context'), input: { hint: L('要保留的重点', 'what to keep') } },
      ...this.rt.customCommands().map(c => ({ name: c.name, description: c.description || c.name, ...(c.args ? { input: { hint: c.args } } : {}) })),
    ]
    const names = availableCommands.map(c => c.name).join()
    if (names === this.names) return
    this.names = names
    this.send({ sessionUpdate: 'available_commands_update', availableCommands })
  }

  modes() {
    const t = MODE_TEXT()
    return { currentModeId: this.rt.permissions.mode, availableModes: MODES.map(m => ({ id: m, name: t[m][0], description: t[m][1] })) }
  }
  async options(): Promise<SessionConfigOption[]> {
    const { rt } = this
    const eps = rt.endpoints()
    const late = new Promise<undefined>(r => void setTimeout(r, 4000))
    const lists = await Promise.all(eps.map(e => Promise.race([rt.listModels(e).catch(() => undefined), late])))
    const now = rt.selected && refKey(rt.selected.ref)
    const groups = eps.map((e, i) => ({ group: e.id, name: e.name, options: (lists[i]?.models ?? []).map(m => ({ value: refKey({ provider: e.id, id: m.id }), name: m.label })) }))
    if (now && !groups.some(g => g.options.some(o => o.value === now))) groups.find(g => g.group === rt.selected!.ref.provider)?.options.unshift({ value: now, name: rt.selected!.info.label })
    const m = this.modes()
    const eff = rt.selected?.info.effort
    const levels = [...(eff?.canDisable ? ['off'] : []), ...(eff?.levels ?? [])]
    return [
      { type: 'select', id: 'mode', category: 'mode', name: L('权限', 'Permissions'), currentValue: m.currentModeId, options: m.availableModes.map(x => ({ value: x.id, name: x.name, description: x.description })) },
      { type: 'select', id: 'model', category: 'model', name: L('模型', 'Model'), currentValue: now ?? '', options: groups.filter(g => g.options.length) },
      {
        type: 'select', id: 'effort', category: 'thought_level', name: L('思考强度', 'Effort'), currentValue: rt.supercode ? 'supercode' : (rt.effort ?? 'auto'),
        options: [{ value: 'auto', name: L('自动', 'Automatic') }, ...levels.map(l => ({ value: l, name: l })), { value: 'supercode', name: 'supercode', description: L('最高强度，并由多个 Agent 分工', 'Highest level, with several agents sharing the work') }],
      },
    ]
  }
  setMode(m: string): void {
    if (!MODES.includes(m as PermissionMode)) throw RequestError.invalidParams({ mode: m })
    this.rt.permissions.mode = m as PermissionMode
  }
  async set(id: string, value: unknown): Promise<void> {
    if (typeof value !== 'string') throw RequestError.invalidParams({ [id]: value })
    if (id === 'mode') this.setMode(value)
    else if (id === 'model') {
      const cost = this.rt.switchCost()
      if (cost) this.note(cost)
      const i = value.indexOf('/')
      const { notice } = await this.rt.selectModel({ provider: value.slice(0, i), id: value.slice(i + 1) }, { remember: false }).catch((e: Error) => {
        throw RequestError.invalidParams({ model: value }, e.message)
      })
      if (notice) this.note(notice)
    } else if (id === 'effort') {
      const e = this.rt.selected?.info.effort
      if (!['auto', 'supercode', ...(e?.levels ?? []), ...(e?.canDisable ? ['off'] : [])].includes(value)) throw RequestError.invalidParams({ effort: value })
      const cost = this.rt.switchCost()
      if (cost) this.note(cost)
      this.rt.setSupercode(value === 'supercode')
      if (value !== 'supercode') this.rt.setEffort(value === 'auto' ? undefined : value, { remember: false })
    } else throw RequestError.invalidParams({ configId: id })
  }

  async prompt(blocks: ContentBlock[], signal: AbortSignal): Promise<{ stopReason: 'end_turn' | 'max_turn_requests' | 'refusal' | 'cancelled' }> {
    if (this.running) throw RequestError.invalidRequest(undefined, L('上一条消息还在处理', 'The previous message is still being answered'))
    if (!this.rt.selected) throw RequestError.invalidRequest(undefined, L('请先选择模型', 'Choose a model first'))
    const ac = (this.running = new AbortController())
    const stop = () => ac.abort()
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    try {
      if (!this.warned) {
        this.warned = true
        for (const s of this.rt.skipped) this.note(L(`未加载项目里的 ${s.kind === 'mcp' ? 'MCP 服务器' : 'hook'} ${s.name}：还没有批准。在终端里运行一次 ${BRAND.command} 即可确认。`, `The project's ${s.kind === 'mcp' ? 'MCP server' : 'hook'} ${s.name} is not loaded, because it has not been approved. Run ${BRAND.command} in a terminal once to decide.`))
      }
      const { text, extra } = fromPrompt(blocks)
      const compact = /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim())
      if (compact) {
        const ok = await this.rt.agent.compact(ac.signal, compact[1])
        this.send(chunk('agent_message_chunk', ok ? L('上下文已压缩。', 'The context was compacted.') : L('没有压缩上下文。', 'The context was not compacted.'), `m${++this.message}`))
        return { stopReason: ac.signal.aborted ? 'cancelled' : 'end_turn' }
      }
      const m: UserMessage = (await this.rt.expand(text, ac.signal)) ?? (await this.rt.message(text))
      const r = await this.rt.run({ ...m, blocks: [...m.blocks, ...extra] }, ac.signal)
      if (this.timer) clearTimeout(this.timer)
      this.flush()
      if (r.reason === 'error') {
        const ad = r.error && errorAdvice(r.error, this.rt.selected.endpoint.keyUrl)
        throw RequestError.internalError(undefined, ad ? `${ad.title}: ${r.error!.message}${ad.hint ? `\n${ad.hint}` : ''}` : 'failed')
      }
      return { stopReason: r.reason === 'aborted' ? 'cancelled' : r.reason === 'refusal' ? 'refusal' : r.reason === 'limit' ? 'max_turn_requests' : 'end_turn' }
    } finally {
      signal.removeEventListener('abort', stop)
      this.running = undefined
    }
  }
  cancel(): void {
    this.running?.abort()
  }
  async close(): Promise<void> {
    this.cancel()
    if (this.timer) clearTimeout(this.timer)
    await this.rt.close()
  }
}

/** Serves one editor over stdin and stdout until it hangs up. */
export async function serveAcp(input: ReadableStream<Uint8Array>, output: WritableStream<Uint8Array>): Promise<void> {
  const sessions = new Map<string, Session>()
  const get = (id: string): Session => {
    const s = sessions.get(id)
    if (!s) throw RequestError.sessionNotFound(id)
    return s
  }
  const open = async (client: AgentContext, p: { cwd: string; mcpServers?: McpServer[]; configOptions?: InitialSessionConfigOption[] }, o: { sessionId?: string; replay?: boolean } = {}) => {
    if (!path.isAbsolute(p.cwd)) throw RequestError.invalidParams({ cwd: p.cwd })
    if (o.sessionId) await sessions.get(o.sessionId)?.close()
    const s = new Session(client, p.cwd)
    try {
      await s.open(p.mcpServers ?? [], { ...o, ...(p.configOptions ? { config: p.configOptions } : {}) })
    } catch (e) {
      await s.close()
      throw e instanceof RequestError ? e : RequestError.internalError(undefined, (e as Error).message)
    }
    sessions.set(s.id, s)
    return { s, state: { modes: s.modes(), configOptions: await s.options() } }
  }
  const M = methods.agent
  const connection = agent({ name: BRAND.command })
    .onRequest(M.initialize, ({ params }) => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: BRAND.command, title: BRAND.name, version: VERSION },
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true }, mcpCapabilities: { http: true, sse: true }, sessionCapabilities: { list: {}, resume: {}, close: {} } },
      // Keys are only ever typed into our own screen, never sent through the editor.
      authMethods: params.clientCapabilities?.auth?.terminal ? [{ type: 'terminal' as const, id: 'setup', name: L('在终端里设置供应商', 'Set up a provider in the terminal'), args: ['provider', 'add'] }] : [],
    }))
    .onRequest(M.authenticate, () => ({}))
    .onRequest(M.session.new, async ({ params, client }) => {
      const { s, state } = await open(client, params)
      return { sessionId: s.id, ...state }
    })
    .onRequest(M.session.load, async ({ params, client }) => (await open(client, params, { sessionId: params.sessionId, replay: true })).state)
    .onRequest(M.session.resume, async ({ params, client }) => (await open(client, params, { sessionId: params.sessionId })).state)
    .onRequest(M.session.list, ({ params }) => {
      const cwd = params.cwd ?? process.cwd()
      return { sessions: new Runtime({ cwd, ask: null, emit() {} }).sessions().map(s => ({ sessionId: s.id, cwd, title: s.title, updatedAt: new Date(s.updated).toISOString() })) }
    })
    .onRequest(M.session.close, async ({ params }) => {
      await get(params.sessionId).close()
      sessions.delete(params.sessionId)
      return {}
    })
    .onRequest(M.session.setMode, ({ params }) => {
      get(params.sessionId).setMode(params.modeId)
      return {}
    })
    .onRequest(M.session.setConfigOption, async ({ params }) => {
      const s = get(params.sessionId)
      await s.set(params.configId, params.value)
      return { configOptions: await s.options() }
    })
    .onRequest(M.session.prompt, ({ params, signal }) => get(params.sessionId).prompt(params.prompt, signal))
    .onNotification(M.session.cancel, ({ params }) => sessions.get(params.sessionId)?.cancel())
    .connect(ndJsonStream(output, input))
  await connection.closed
  await Promise.all([...sessions.values()].map(s => s.close()))
}

export async function acpCommand(): Promise<number> {
  // Only protocol messages may reach stdout.
  console.log = console.info = console.debug = (...a: unknown[]) => console.error(...a)
  await serveAcp(Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>, Writable.toWeb(process.stdout) as WritableStream<Uint8Array>)
  return 0
}
