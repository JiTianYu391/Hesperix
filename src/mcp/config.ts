import { existsSync } from 'node:fs'
import path from 'node:path'
import { fingerprint } from '../compat/trust.ts'
import type { Report, Scope } from '../compat/sources.ts'
import { L } from '../core/i18n.ts'
import { readJson, userDir, writeJson } from '../core/paths.ts'

export interface ServerSpec {
  type?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  /** Milliseconds a tool call may take. */
  timeout?: number
  oauth?: { clientId?: string; callbackPort?: number; scopes?: string }
}
export interface ServerConfig {
  name: string
  spec: ServerSpec
  scope: Scope
  source: string
  /** Changes with every edit of the definition. */
  key: string
  vars?: Record<string, string>
}

export const USER_MCP = (): string => userDir('mcp.json')
export const kindOf = (s: ServerSpec): 'stdio' | 'http' | 'sse' => {
  const t = s.type?.toLowerCase()
  if (t === 'sse') return 'sse'
  if (t === 'http' || t === 'streamable-http' || t === 'streamablehttp') return 'http'
  return s.url && !s.command ? 'http' : 'stdio'
}

const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const record = (v: unknown): Record<string, string> | undefined => (obj(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => ['string', 'number', 'boolean'].includes(typeof x)).map(([k, x]) => [k, String(x)])) : undefined)

/** Checks one entry of `mcpServers`. Returns a reason when it cannot be used. */
export function parseServer(raw: unknown): ServerSpec | string {
  if (!obj(raw)) return 'is not an object'
  const s: ServerSpec = {}
  if (typeof raw.type === 'string') s.type = raw.type
  if (typeof raw.command === 'string') s.command = raw.command
  if (Array.isArray(raw.args)) s.args = raw.args.map(String)
  if (typeof raw.cwd === 'string') s.cwd = raw.cwd
  const url = raw.url ?? raw.httpUrl
  if (typeof url === 'string') s.url = url
  const env = record(raw.env)
  if (env) s.env = env
  const headers = record(raw.headers)
  if (headers) s.headers = headers
  if (typeof raw.timeout === 'number' && raw.timeout > 0) s.timeout = raw.timeout
  if (obj(raw.oauth)) s.oauth = { ...(typeof raw.oauth.clientId === 'string' ? { clientId: raw.oauth.clientId } : {}), ...(Number(raw.oauth.callbackPort) > 0 ? { callbackPort: Number(raw.oauth.callbackPort) } : {}), ...(typeof raw.oauth.scopes === 'string' ? { scopes: raw.oauth.scopes } : {}) }
  if (s.type && !['stdio', 'http', 'streamable-http', 'streamablehttp', 'sse'].includes(s.type.toLowerCase())) return `has the unknown type "${s.type}"`
  if (kindOf(s) === 'stdio' ? !s.command : !s.url) return kindOf(s) === 'stdio' ? 'has no command' : 'has no url'
  return s
}

const KNOWN = ['type', 'command', 'args', 'cwd', 'url', 'httpUrl', 'env', 'headers', 'timeout', 'oauth', 'description', 'disabled', 'enabled']

export function readServers(file: string, scope: Scope, report: Report, extra: { prefix?: string; vars?: Record<string, string>; raw?: unknown } = {}): ServerConfig[] {
  let j: unknown = extra.raw
  if (j === undefined) {
    if (!existsSync(file)) return []
    try {
      j = readJson(file)
    } catch (e) {
      report.error(file, (e as Error).message)
      return []
    }
  }
  const all = obj(j) ? (obj(j.mcpServers) ? j.mcpServers : extra.raw !== undefined ? j : undefined) : undefined
  if (!obj(all)) {
    report.error(file, 'has no "mcpServers" object')
    return []
  }
  const out: ServerConfig[] = []
  for (const [n, raw] of Object.entries(all)) {
    const spec = parseServer(raw)
    if (typeof spec === 'string') {
      report.error(file, `MCP server "${n}" ${spec}`)
      continue
    }
    report.unsupported(`${file} (${n})`, raw as Record<string, unknown>, KNOWN)
    if ((raw as Record<string, unknown>).disabled === true || (raw as Record<string, unknown>).enabled === false) {
      report.info(file, `MCP server "${n}" is switched off in the file`)
      continue
    }
    out.push({ name: (extra.prefix ? `${extra.prefix}:` : '') + n, spec, scope, source: file, key: fingerprint('mcp', { name: n, raw }), ...(extra.vars ? { vars: extra.vars } : {}) })
  }
  return out
}

/** Project before user; the first definition of a name wins as a whole. */
export function loadServers(root: string, plugins: ServerConfig[], report: Report): ServerConfig[] {
  const all = [...readServers(path.join(root, '.mcp.json'), 'project', report), ...readServers(USER_MCP(), 'user', report), ...plugins]
  const map = new Map<string, ServerConfig>()
  for (const s of all) {
    const had = map.get(s.name)
    if (had) report.info(s.source, `MCP server "${s.name}" is replaced by the one in ${had.source}`)
    else map.set(s.name, s)
  }
  return [...map.values()]
}

/** `${VAR}` and `${VAR:-default}`. Throws when a variable without default is missing. */
export function expandVars(s: string, env: Record<string, string | undefined>): string {
  return s.replace(/\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g, (_, k: string, d: string | undefined) => {
    const v = env[k]
    if (v !== undefined && (v !== '' || d === undefined)) return v
    if (d !== undefined) return d
    throw new Error(L(`环境变量 ${k} 没有设置`, `The environment variable ${k} is not set`))
  })
}
export function expandServer(c: ServerConfig, env: NodeJS.ProcessEnv = process.env): ServerSpec {
  const e = { ...env, ...c.vars }
  const x = (s: string) => expandVars(s, e)
  const map = (r: Record<string, string> | undefined) => r && Object.fromEntries(Object.entries(r).map(([k, v]) => [k, x(v)]))
  const { spec: s } = c
  return { ...s, ...(s.command ? { command: x(s.command) } : {}), ...(s.args ? { args: s.args.map(x) } : {}), ...(s.url ? { url: x(s.url) } : {}), ...(s.cwd ? { cwd: x(s.cwd) } : {}), ...(s.env ? { env: map(s.env)! } : {}), ...(s.headers ? { headers: map(s.headers)! } : {}) }
}

/** Everything someone has to see before letting it run; variables stay unexpanded. */
export function describeServer(s: ServerSpec): string {
  const q = (a: string) => (/^[\w@%+=:,./~${}-]+$/.test(a) ? a : JSON.stringify(a))
  const lines = kindOf(s) === 'stdio' ? [[s.command!, ...(s.args ?? [])].map(q).join(' ')] : [`${kindOf(s)}: ${s.url}`]
  if (s.cwd) lines.push(`cwd: ${s.cwd}`)
  for (const [k, v] of Object.entries(s.env ?? {})) lines.push(`env ${k}=${v}`)
  for (const [k, v] of Object.entries(s.headers ?? {})) lines.push(`header ${k}: ${v}`)
  return lines.join('\n')
}

interface UserFile {
  mcpServers?: Record<string, unknown>
}
export const readUserServers = (): Record<string, unknown> => readJson<UserFile>(USER_MCP())?.mcpServers ?? {}
export function saveUserServer(name: string, spec: ServerSpec | null): void {
  const j = readJson<UserFile>(USER_MCP()) ?? {}
  const all = { ...j.mcpServers }
  if (spec === null) delete all[name]
  else all[name] = spec
  writeJson(USER_MCP(), { ...j, mcpServers: all }, true)
}
