import path from 'node:path'
import { homeDir } from '../core/paths.ts'
import { isInside, resolveReal } from './paths.ts'
import { splitShell, unwrap } from './shell.ts'

export type RuleKind = 'allow' | 'ask' | 'deny'
export interface Rule {
  kind: RuleKind
  /** Internal tool name, a permission group ('read' | 'edit'), or an MCP pattern. */
  tool: string
  spec: string | null
  source: string
  text: string
  /** Directory that `/path` specs are relative to. */
  base: string
}

/** What a tool call wants to do; the only thing the permission engine looks at. */
export type Access =
  | { kind: 'none' }
  | { kind: 'read'; paths: string[] }
  | { kind: 'write'; paths: string[]; /** Ask even when edits are accepted automatically. */ confirm?: boolean }
  | { kind: 'command'; command: string; readOnly?: boolean }
  | { kind: 'fetch'; url: string }
  | { kind: 'search'; query: string }
  | { kind: 'tool'; name: string }
  | { kind: 'agent'; name: string }

/** Tool names used by other agents, mapped to the permission group that covers them here. */
export const TOOL_ALIASES: Record<string, string> = {
  read: 'read', glob: 'read', grep: 'read', ls: 'read', notebookread: 'read', read_file: 'read', list_directory: 'read',
  write: 'edit', edit: 'edit', multiedit: 'edit', multi_edit: 'edit', notebookedit: 'edit', delete: 'edit', write_file: 'edit', replace: 'edit', apply_patch: 'edit',
  bash: 'bash', shell: 'bash', powershell: 'bash', run_shell_command: 'bash', git: 'bash',
  webfetch: 'web_fetch', web_fetch: 'web_fetch', websearch: 'web_search', web_search: 'web_search', google_web_search: 'web_search',
  task: 'task', agent: 'task', skill: 'skill', todowrite: 'todo', todoread: 'todo', todo: 'todo',
}

export type ParsedRule = { rule: Rule } | { ignored: string }

export function parseRule(text: string, kind: RuleKind, source: string, base: string): ParsedRule {
  const m = /^([A-Za-z_][\w*.-]*)(?:\(([\s\S]*)\))?$/.exec(text.trim())
  if (!m) return { ignored: `${text}: unrecognised syntax` }
  const raw = m[1]!
  let spec: string | null = m[2] === undefined || m[2] === '*' || m[2] === '' ? null : m[2]
  let tool: string
  if (raw.startsWith('mcp__')) {
    if (spec !== null) {
      // Parameter rules are not supported: refuse the whole tool rather than let calls through.
      if (kind === 'allow') return { ignored: `${text}: MCP parameter rules are not supported` }
      spec = null
    }
    if (kind === 'allow' && /^mcp__[^_]*\*/.test(raw)) return { ignored: `${text}: allow rules must name a server` }
    tool = raw
  } else {
    const t = TOOL_ALIASES[raw.toLowerCase()]
    if (!t) return { ignored: `${text}: no such tool here` }
    tool = t
    if (raw.toLowerCase() === 'git' && spec !== null) spec = `git ${spec}`
    const paramRule = spec !== null && /^\w+:[^*/]/.test(spec) && tool !== 'bash' && !(tool === 'web_fetch' && spec.startsWith('domain:'))
    if (paramRule) {
      if (kind === 'allow') return { ignored: `${text}: parameter rules are not supported` }
      spec = null
    }
  }
  return { rule: { kind, tool, spec, source, text, base } }
}

export function globToRegExp(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i++
        }
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else if (c === '{') {
      const end = glob.indexOf('}', i)
      if (end < 0) re += '\\{'
      else {
        re += `(?:${glob.slice(i + 1, end).split(',').map(s => s.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|')})`
        i = end
      }
    } else re += c.replace(/[.+^$()|[\]\\}]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, process.platform === 'win32' || process.platform === 'darwin' ? 'i' : '')
}

const posix = (p: string): string => p.split(path.sep).join('/')

export function matchPath(spec: string, target: string, base: string, cwd: string, kind: RuleKind): boolean {
  let pattern = spec
  let root: string
  if (pattern.startsWith('//') || pattern.startsWith('~/')) {
    const drive = /^\/\/([A-Za-z]:)\//.exec(pattern)
    const parts = pattern.slice(drive ? 5 : 2).split('/').filter(Boolean)
    const glob = parts.findIndex(p => /[*?{]/.test(p))
    // The directories named in full are resolved below, so a rule for /tmp also holds where /tmp is a link.
    const fixed = glob < 0 ? parts : parts.slice(0, glob)
    root = path.resolve(pattern.startsWith('~') ? homeDir() : drive ? `${drive[1]}/` : path.parse(target).root, ...fixed)
    pattern = parts.slice(fixed.length).join('/')
  } else if (pattern.startsWith('/')) {
    root = base
    pattern = pattern.slice(1)
  } else {
    root = cwd
    pattern = pattern.replace(/^\.\//, '')
    // A bare name, or any pattern that restricts, applies at every depth.
    if (!pattern.includes('/') || (kind !== 'allow' && !spec.startsWith('./'))) pattern = pattern.startsWith('**/') ? pattern : `**/${pattern}`
  }
  const real = resolveReal(target)
  const candidates = [path.resolve(target), real]
  const re = globToRegExp(pattern)
  const dir = globToRegExp(`${pattern.replace(/\/$/, '')}/**`)
  const roots = [path.resolve(root), resolveReal(root)]
  const hit = (t: string) => roots.some(r => isInside(r, t) && (!pattern || re.test(posix(path.relative(r, t))) || dir.test(posix(path.relative(r, t)))))
  // Allowing needs both the given and the resolved path to match; refusing needs either.
  return kind === 'allow' ? candidates.every(hit) : candidates.some(hit)
}

export function matchCommand(spec: string, command: string): boolean {
  let s = spec
  if (s.endsWith(':*')) s = `${s.slice(0, -2)} *`
  if (s.endsWith(' *')) {
    // `ls *` also matches a bare `ls`.
    const head = s.slice(0, -2)
    if (!head.includes('*')) return command === head || command.startsWith(`${head} `)
  }
  return new RegExp(`^${s.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '[\\s\\S]*')}$`).test(command)
}

function matchDomain(spec: string, url: string): boolean {
  if (!spec.startsWith('domain:')) return false
  const d = spec.slice(7).toLowerCase()
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return false
  }
  if (d === '*') return true
  return d.startsWith('*.') ? host.endsWith(d.slice(1)) && host.length > d.length - 1 : host === d
}

/** Does this rule cover the access? For allow rules every part must be covered, for others any part. */
export function ruleMatches(r: Rule, a: Access, cwd: string): boolean {
  const allow = r.kind === 'allow'
  switch (a.kind) {
    case 'none':
      return false
    case 'read':
    case 'write': {
      const group = a.kind === 'read' ? 'read' : 'edit'
      // Refusing to read a file also refuses to overwrite it.
      if (r.tool !== group && !(r.tool === 'read' && a.kind === 'write' && r.kind === 'deny')) return false
      if (r.spec === null) return true
      const f = (p: string) => matchPath(r.spec!, p, r.base, cwd, r.kind)
      return a.paths.length > 0 && (allow ? a.paths.every(f) : a.paths.some(f))
    }
    case 'command': {
      if (r.tool !== 'bash') return false
      if (r.spec === null) return true
      const { segments, opaque } = splitShell(a.command)
      if (allow) return !opaque && segments.length > 0 && segments.every(s => matchCommand(r.spec!, unwrap(s, true)))
      return segments.some(s => matchCommand(r.spec!, unwrap(s, false)) || matchCommand(r.spec!, s))
    }
    case 'fetch':
      return r.tool === 'web_fetch' && (r.spec === null || matchDomain(r.spec, a.url) || (!allow && !r.spec.startsWith('domain:')))
    case 'search':
      return r.tool === 'web_search'
    case 'agent':
      return r.tool === 'task' && (r.spec === null || r.spec === a.name)
    case 'tool': {
      if (!r.tool.startsWith('mcp__')) return a.name === r.tool || (a.name.startsWith('skill:') && r.tool === 'skill' && (r.spec === null || r.spec.replace(/ \*$/, '') === a.name.slice(6)))
      if (r.tool.includes('*')) return new RegExp(`^${r.tool.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '.*')}$`).test(a.name)
      return a.name === r.tool || a.name.startsWith(`${r.tool}__`)
    }
  }
}

/** For compound commands, several allow rules together may cover all parts. */
export function commandCovered(rules: Rule[], command: string): boolean {
  const { segments, opaque } = splitShell(command)
  if (rules.some(r => r.tool === 'bash' && r.spec === null)) return true
  if (opaque || !segments.length) return false
  return segments.every(s => rules.some(r => r.tool === 'bash' && r.spec !== null && matchCommand(r.spec, unwrap(s, true))))
}
