import type { Client, Prompt, Resource, Tool as McpTool, Transport } from '@modelcontextprotocol/client'
import { pathToFileURL } from 'node:url'
import { BRAND, env } from '../brand.ts'
import { L } from '../core/i18n.ts'
import { expandPath } from '../permission/paths.ts'
import { childEnv, plain } from '../tools/process.ts'
import { VERSION } from '../version.ts'
import { expandServer, kindOf, type ServerConfig, type ServerSpec } from './config.ts'
import { listenForCallback, openBrowser, Provider, TokenStore } from './oauth.ts'

export type ServerStatus = 'off' | 'waiting' | 'connecting' | 'ready' | 'auth' | 'failed'

export interface Server {
  config: ServerConfig
  status: ServerStatus
  error?: string
  /** `modern` = stateless 2026-07-28 protocol, `legacy` = initialize handshake. */
  era?: string
  version?: string
  instructions?: string
  tools: McpTool[]
  prompts: Prompt[]
  resources: Resource[]
}

interface Live extends Server {
  client?: Client
  pid?: number
  /** Raised with every connect, so late events of an old connection are ignored. */
  turn: number
  pending?: Promise<void>
}

const CONNECT_MS = () => Number(env('MCP_CONNECT_TIMEOUT_MS')) || 30_000
const CALL_MS = 600_000
const status = (e: unknown): number | undefined => {
  const x = e as { status?: number; code?: number; data?: { status?: number }; cause?: { status?: number } }
  return x?.status ?? x?.data?.status ?? x?.cause?.status ?? (typeof x?.code === 'number' && x.code >= 400 ? x.code : undefined)
}

const pids = new Set<number>()
process.on('exit', () => {
  for (const p of pids)
    try {
      process.kill(p)
    } catch {
      // Already gone.
    }
})

/** All MCP servers of a session. One that fails never affects the others. */
export class McpManager {
  private readonly all = new Map<string, Live>()
  private readonly cwd: string
  private readonly root: string
  onChange: () => void = () => {}

  constructor(o: { cwd: string; root: string }) {
    this.cwd = o.cwd
    this.root = o.root
  }

  /** `run` says whether a server may start; the others are listed but stay down. */
  add(config: ServerConfig, state: 'run' | 'off' | 'waiting'): void {
    const s: Live = { config, status: state === 'run' ? 'connecting' : state, tools: [], prompts: [], resources: [], turn: 0 }
    this.all.set(config.name, s)
    if (state === 'run') void this.connect(s)
  }
  get servers(): Server[] {
    return [...this.all.values()]
  }
  get(name: string): Server | undefined {
    return this.all.get(name)
  }
  private changed(): void {
    this.onChange()
  }

  /** Resolves when every server is up or has failed, at the latest after `ms`. */
  async settled(ms: number): Promise<void> {
    const p = [...this.all.values()].flatMap(s => s.pending ?? [])
    if (!p.length) return
    let t: NodeJS.Timeout | undefined
    await Promise.race([Promise.allSettled(p), new Promise(r => (t = setTimeout(r, ms)))])
    clearTimeout(t)
  }

  private connect(s: Live, login?: Provider): Promise<void> {
    const turn = ++s.turn
    s.status = 'connecting'
    delete s.error
    this.changed()
    const p = this.open(s, turn, login).catch((e: unknown) => {
      if (s.turn !== turn) return
      const auth = status(e) === 401 || (e as Error)?.name === 'UnauthorizedError'
      s.status = auth ? 'auth' : 'failed'
      s.error = auth ? L('需要登录', 'login required') : ((e as Error).message ?? String(e)).slice(0, 500)
    })
    s.pending = p.finally(() => {
      if (s.turn === turn) delete s.pending
      this.changed()
    })
    return s.pending
  }

  private async transport(spec: ServerSpec, kind: 'stdio' | 'http' | 'sse', provider: Provider | undefined): Promise<{ t: Transport; stderr: () => string; pid: () => number | null }> {
    const none = { stderr: () => '', pid: () => null }
    if (kind === 'stdio') {
      const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio')
      const vars = Object.fromEntries(Object.entries(childEnv(spec.env)).filter((e): e is [string, string] => e[1] !== undefined))
      const t = new StdioClientTransport({ command: spec.command!, args: spec.args ?? [], env: vars, cwd: spec.cwd ? expandPath(spec.cwd, this.root) : this.cwd, stderr: 'pipe' })
      let err = ''
      t.stderr?.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-4000)))
      return { t, stderr: () => plain(err).trim(), pid: () => t.pid }
    }
    const { SSEClientTransport, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
    const url = new URL(spec.url!)
    const o = { ...(spec.headers ? { requestInit: { headers: spec.headers } } : {}), ...(provider ? { authProvider: provider } : {}) }
    return { t: kind === 'sse' ? new SSEClientTransport(url, o) : new StreamableHTTPClientTransport(url, o), ...none }
  }

  private async open(s: Live, turn: number, login?: Provider): Promise<void> {
    await this.drop(s)
    const spec = expandServer(s.config)
    const kind = kindOf(spec)
    let provider = login
    if (!provider && kind !== 'stdio') {
      const store = new TokenStore(s.config.name, spec.url!)
      const saved = await store.read()
      if (saved.tokens) provider = new Provider(store, saved, spec.oauth ?? {})
    }
    try {
      await this.attempt(s, turn, spec, kind, provider)
    } catch (e) {
      // Servers from before Streamable HTTP answer the first POST with an error.
      if (kind === 'http' && !spec.type && [400, 404, 405].includes(status(e) ?? 0)) await this.attempt(s, turn, spec, 'sse', provider)
      else throw e
    }
  }

  private async attempt(s: Live, turn: number, spec: ServerSpec, kind: 'stdio' | 'http' | 'sse', provider: Provider | undefined): Promise<void> {
    const { Client } = await import('@modelcontextprotocol/client')
    const { t, stderr, pid } = await this.transport(spec, kind, provider)
    const timeout = CONNECT_MS()
    const update = <K extends 'tools' | 'prompts' | 'resources'>(k: K) => ({
      onChanged: (e: Error | null, items: Live[K] | null) => {
        if (e || !items || s.turn !== turn) return
        s[k] = items
        this.changed()
      },
    })
    const client = new Client(
      { name: BRAND.command, version: VERSION },
      { capabilities: { roots: {} }, versionNegotiation: { mode: 'auto', probe: { timeoutMs: Math.min(10_000, timeout / 2) } }, listChanged: { tools: update('tools'), prompts: update('prompts'), resources: update('resources') } } as ConstructorParameters<typeof Client>[1],
    )
    client.setRequestHandler('roots/list', () => ({ roots: [{ uri: pathToFileURL(this.root).href }] }))
    client.onerror = () => {}
    try {
      await client.connect(t, { timeout })
      const p = pid()
      if (p) pids.add((s.pid = p))
      const caps = client.getServerCapabilities()
      const o = { timeout }
      const [tools, prompts, resources] = await Promise.all([
        caps?.tools ? client.listTools(undefined, o).then(r => r.tools) : [],
        // Only the tools are essential.
        caps?.prompts ? client.listPrompts(undefined, o).then(r => r.prompts, () => []) : [],
        caps?.resources ? client.listResources(undefined, o).then(r => r.resources, () => []) : [],
      ])
      if (s.turn !== turn) return void (await client.close())
      client.onclose = () => {
        if (s.turn !== turn || s.client !== client) return
        if (s.pid) pids.delete(s.pid)
        delete s.client
        s.status = 'failed'
        s.error = L('连接断开', 'the connection was lost') + (stderr() ? `\n${stderr().split('\n').slice(-5).join('\n')}` : '')
        this.changed()
      }
      const info = client.getServerVersion()
      const text = client.getInstructions()
      Object.assign(s, { client, tools, prompts, resources, status: 'ready', era: client.getProtocolEra(), ...(info ? { version: `${info.name} ${info.version}` } : {}), ...(text ? { instructions: text } : {}) })
    } catch (e) {
      const err = stderr()
      await client.close().catch(() => {})
      if (err && e instanceof Error) e.message += `\n${err.split('\n').slice(-8).join('\n')}`
      throw e
    }
  }

  private async drop(s: Live): Promise<void> {
    const c = s.client
    delete s.client
    if (s.pid) pids.delete(s.pid)
    delete s.pid
    await c?.close().catch(() => {})
  }

  async reconnect(name: string): Promise<void> {
    const s = this.all.get(name)
    if (s) await this.connect(s)
  }
  async disable(name: string): Promise<void> {
    const s = this.all.get(name)
    if (!s) return
    s.turn++
    await this.drop(s)
    Object.assign(s, { status: 'off', tools: [], prompts: [], resources: [] })
    this.changed()
  }

  /** Logs in through the browser. `show` gets the address, for machines without one; `paste` may deliver the final address by hand. */
  async login(name: string, o: { show(url: string): void; paste?: Promise<string | null>; signal?: AbortSignal }): Promise<void> {
    const s = this.all.get(name)
    if (!s || kindOf(s.config.spec) === 'stdio') throw new Error(L('这个服务器不需要登录', 'This server has no login'))
    const spec = expandServer(s.config)
    const store = new TokenStore(name, spec.url!)
    const saved = await store.read()
    delete saved.tokens
    let provider: Provider | undefined
    const cb = await listenForCallback(spec.oauth?.callbackPort ?? saved.port, () => provider?.nonce ?? '')
    try {
      // A registered client is bound to its address.
      if (saved.port !== cb.port) delete saved.client
      let asked = false
      provider = new Provider(store, { ...saved, port: cb.port }, spec.oauth ?? {}, url => {
        asked = true
        o.show(url.href)
        try {
          openBrowser(url)
        } catch (e) {
          o.show((e as Error).message)
        }
      })
      await this.connect(s, provider)
      if (s.status === 'ready' || !asked) {
        if (s.status !== 'ready') throw new Error(s.error ?? 'failed')
        return
      }
      const stop = new Promise<never>((_, no) => {
        const t = setTimeout(() => no(new Error(L('等待登录超时', 'The login took too long'))), 300_000)
        t.unref()
        o.signal?.addEventListener('abort', () => no(new Error(L('已取消', 'Cancelled'))), { once: true })
      })
      const pasted = o.paste?.then(v => (v ? new URL(v).searchParams : new Promise<never>(() => {})))
      const params = await Promise.race([cb.result, stop, ...(pasted ? [pasted] : [])])
      if (params.get('state') !== provider.nonce) throw new Error(L('返回的地址不属于这次登录', 'That address does not belong to this login'))
      if (!params.has('code')) throw new Error(params.get('error_description') ?? params.get('error') ?? 'no code')
      const { t } = await this.transport(spec, kindOf(spec), provider)
      await (t as unknown as { finishAuth(p: URLSearchParams): Promise<void> }).finishAuth(params)
      await t.close().catch(() => {})
      await this.connect(s)
      if ((s.status as ServerStatus) !== 'ready') throw new Error(s.error ?? 'failed')
    } finally {
      cb.close()
    }
  }
  async logout(name: string): Promise<void> {
    const s = this.all.get(name)
    if (!s?.config.spec.url) return
    await new TokenStore(name, expandServer(s.config).url!).write(null)
    await this.connect(s)
  }

  private async client(name: string): Promise<Client> {
    const s = this.all.get(name)
    if (!s) throw new Error(`There is no MCP server "${name}"`)
    if (s.pending) await s.pending
    // One attempt to bring a crashed server back.
    if (!s.client && s.status === 'failed') await this.connect(s)
    if (!s.client) throw new Error(`The MCP server "${name}" is not available (${s.status}${s.error ? `: ${s.error.split('\n')[0]}` : ''})`)
    return s.client
  }
  async call(name: string, tool: string, args: Record<string, unknown>, signal: AbortSignal, progress: (text: string) => void) {
    const c = await this.client(name)
    const timeout = this.all.get(name)!.config.spec.timeout ?? CALL_MS
    return c.callTool({ name: tool, arguments: args }, { signal, timeout, resetTimeoutOnProgress: true, onprogress: p => progress(p.message ?? (p.total ? `${p.progress}/${p.total}` : String(p.progress))) })
  }
  async prompt(name: string, prompt: string, args: Record<string, string>): Promise<string> {
    const r = await (await this.client(name)).getPrompt({ name: prompt, arguments: args })
    return r.messages.map(m => (m.content.type === 'text' ? m.content.text : m.content.type === 'resource' && 'text' in m.content.resource ? m.content.resource.text : `[${m.content.type}]`)).join('\n\n')
  }
  async read(name: string, uri: string): Promise<string> {
    const r = await (await this.client(name)).readResource({ uri })
    return r.contents.map(c => ('text' in c ? c.text : `[binary data, ${c.mimeType ?? 'unknown type'}]`)).join('\n')
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.all.values()].map(s => {
        s.turn++
        return this.drop(s)
      }),
    )
  }
}
