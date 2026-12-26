import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { L } from '../core/i18n.ts'
import { homeDir, readJson } from '../core/paths.ts'
import { parseServer, readUserServers, type ServerSpec } from './config.ts'

export const SOURCES = ['claude', 'codex', 'cursor', 'gemini'] as const
export type Source = (typeof SOURCES)[number]

export interface Candidate {
  name: string
  file: string
  spec: ServerSpec
  /** Literal secrets that were replaced: the variable to set, and where the value stands. */
  secrets: { variable: string; where: string }[]
  state: 'new' | 'same' | 'different'
}

const obj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v)
const SECRET_NAME = /key|token|secret|passw|credential|auth|cookie|session|bearer|dsn|pat$/i
/** Long strings without spaces that mix letters and digits, or known prefixes. */
const SECRET_VALUE = /^(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|glpat|xox[abprs]|AKIA|AIza|ntn|lin_api|eyJ)[\w-]{8,}|^(?=[^\s]*\d)(?=[^\s]*[A-Za-z])[\w+/=.-]{28,}$/
const reference = (v: string): boolean => /^\$\{?\w+\}?$/.test(v.trim())
const upper = (s: string): string => s.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase()

/** Keeps references to variables and turns literal secrets into references. */
export function withoutSecrets(name: string, s: ServerSpec): { spec: ServerSpec; secrets: Candidate['secrets'] } {
  const secrets: Candidate['secrets'] = []
  const variable = (hint: string) => {
    const base = upper(hint).startsWith(upper(name)) ? upper(hint) : `${upper(name)}_${upper(hint)}`
    let v = base
    for (let i = 2; secrets.some(x => x.variable === v); i++) v = `${base}_${i}`
    return v
  }
  const swap = (hint: string, where: string): string => {
    const v = variable(hint)
    secrets.push({ variable: v, where })
    return `\${${v}}`
  }
  const spec: ServerSpec = { ...s }
  if (s.env)
    spec.env = Object.fromEntries(
      Object.entries(s.env).map(([k, v]) => {
        if (reference(v) || !(SECRET_NAME.test(k) || SECRET_VALUE.test(v)) || !v) return [k, v]
        // The program reads this very name, so the reference can keep it.
        secrets.push({ variable: k, where: `env ${k}` })
        return [k, `\${${k}}`]
      }),
    )
  if (s.headers)
    spec.headers = Object.fromEntries(
      Object.entries(s.headers).map(([k, v]) => {
        const m = /^(Bearer|Basic|Token)\s+(.+)$/i.exec(v)
        const value = m ? m[2]! : v
        if (/\$\{\w+/.test(value) || !(m || SECRET_NAME.test(k) || SECRET_VALUE.test(value))) return [k, v]
        const r = swap(m || /^authorization$/i.test(k) ? 'TOKEN' : k, `header ${k}`)
        return [k, m ? `${m[1]} ${r}` : r]
      }),
    )
  if (s.args) {
    let hint = ''
    spec.args = s.args.map((a, i) => {
      const before = hint
      hint = ''
      const eq = /^(--?[\w-]+)=(.+)$/s.exec(a)
      if (eq && !reference(eq[2]!) && (SECRET_NAME.test(eq[1]!) || SECRET_VALUE.test(eq[2]!))) return `${eq[1]}=${swap(eq[1]!, `argument ${i + 1}`)}`
      if (/^--?[\w-]+$/.test(a)) {
        if (SECRET_NAME.test(a)) hint = a
        return a
      }
      if (/^\w+:\/\/[^/\s:@]*:[^@\s]+@/.test(a)) return swap('URL', `argument ${i + 1}`)
      if (!reference(a) && !a.includes('/') && (before || SECRET_VALUE.test(a))) return swap(before || 'KEY', `argument ${i + 1}`)
      return a
    })
  }
  if (s.url) {
    try {
      const u = new URL(s.url)
      let hit = false
      for (const [k, v] of [...u.searchParams]) if (!reference(v) && (SECRET_NAME.test(k) || SECRET_VALUE.test(v))) {
        u.searchParams.set(k, swap(k, `url ${k}`))
        hit = true
      }
      if (u.password || u.username) {
        spec.url = swap('URL', 'url')
        hit = false
      }
      if (hit) spec.url = u.href.replace(/%24(?:%7B|\{)(\w+)(?:%7D|\})/gi, '${$1}')
    } catch {
      // Not a plain address, e.g. one with variables in it.
    }
  }
  return { spec, secrets }
}

async function read(from: Source, cwd: string): Promise<{ file: string; servers: Record<string, unknown> }[]> {
  const home = homeDir()
  const json = (file: string, get: (j: any) => unknown = j => j?.mcpServers) => {
    if (!existsSync(file)) return []
    const s = get(readJson(file))
    return obj(s) ? [{ file, servers: s }] : []
  }
  switch (from) {
    case 'claude': {
      const f = path.join(home, '.claude.json')
      return [...json(f), ...json(f, j => j?.projects?.[cwd]?.mcpServers)]
    }
    case 'cursor':
      return json(path.join(home, '.cursor/mcp.json'))
    case 'gemini':
      return json(path.join(home, '.gemini/settings.json'))
    case 'codex': {
      const file = path.join(home, '.codex/config.toml')
      if (!existsSync(file)) return []
      const { parse } = await import('smol-toml')
      const t = parse(readFileSync(file, 'utf8')) as Record<string, any>
      if (!obj(t.mcp_servers)) return []
      return [{
        file,
        servers: Object.fromEntries(
          Object.entries(t.mcp_servers).map(([n, s]: [string, any]) => [
            n,
            {
              ...(s.command ? { command: s.command } : {}), ...(s.args ? { args: s.args } : {}), ...(s.cwd ? { cwd: s.cwd } : {}), ...(s.url ? { url: s.url } : {}),
              // Codex names the variables to pass on instead of writing references.
              env: { ...s.env, ...Object.fromEntries((Array.isArray(s.env_vars) ? s.env_vars : []).filter((v: unknown) => typeof v === 'string').map((v: string) => [v, `\${${v}}`])) },
              headers: { ...s.http_headers, ...Object.fromEntries(Object.entries(s.env_http_headers ?? {}).map(([k, v]) => [k, `\${${String(v)}}`])), ...(s.bearer_token_env_var ? { Authorization: `Bearer \${${s.bearer_token_env_var}}` } : {}) },
              ...(s.tool_timeout_sec ? { timeout: s.tool_timeout_sec * 1000 } : {}),
            },
          ]),
        ),
      }]
    }
  }
}

/** Other programs write `$VAR` or `${env:VAR}` for what is `${VAR}` here. */
const normal = (from: Source, v: string): string => (from === 'cursor' ? v.replace(/\$\{env:(\w+)\}/g, '${$1}') : from === 'gemini' ? v.replace(/\$(\w+)/g, '${$1}') : v)

export async function candidates(from: Source, cwd: string): Promise<{ found: Candidate[]; problems: string[]; files: string[] }> {
  const mine = readUserServers()
  const found: Candidate[] = []
  const problems: string[] = []
  const files: string[] = []
  for (const { file, servers } of await read(from, cwd)) {
    files.push(file)
    for (const [name, raw] of Object.entries(servers)) {
      const parsed = parseServer(JSON.parse(JSON.stringify(raw), (_, v: unknown) => (typeof v === 'string' ? normal(from, v) : v)))
      if (typeof parsed === 'string') {
        problems.push(L(`${name}：${parsed}`, `${name} ${parsed}`))
        continue
      }
      if (parsed.env && !Object.keys(parsed.env).length) delete parsed.env
      if (parsed.headers && !Object.keys(parsed.headers).length) delete parsed.headers
      const { spec, secrets } = withoutSecrets(name, parsed)
      const had = mine[name]
      found.push({ name, file, spec, secrets, state: had === undefined ? 'new' : JSON.stringify(had) === JSON.stringify(spec) ? 'same' : 'different' })
    }
  }
  return { found, problems, files }
}
