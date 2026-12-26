import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { PluginParts } from '../compat/ecosystem.ts'
import type { Place, Report } from '../compat/sources.ts'
import { L } from '../core/i18n.ts'
import { readJson, userDir, writeJson } from '../core/paths.ts'
import { describeServer, readServers, type ServerConfig } from '../mcp/config.ts'
import { isInside } from '../permission/paths.ts'
import { childEnv } from '../tools/process.ts'
import { type Hook, parseHooks } from './index.ts'

const exec = promisify(execFile)
const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export interface Installed {
  name: string
  /** As typed by the user. */
  source: string
  /** Subdirectory within the source. */
  sub?: string
  /** Full commit of a git source, or a hash of the files of a local one. */
  commit: string
  version?: string
  dir: string
  installedAt: string
  enabled: boolean
}
const BASE = (): string => userDir('plugins')
const FILE = (): string => path.join(BASE(), 'installed.json')
export const installed = (): Installed[] => Object.values(readJson<Record<string, Installed>>(FILE()) ?? {})
function save(change: (all: Record<string, Installed>) => void): void {
  const all = readJson<Record<string, Installed>>(FILE()) ?? {}
  change(all)
  writeJson(FILE(), all, true)
}

/** What a plugin directory contains, read without running anything. */
export interface PluginContent {
  name: string
  version?: string
  description?: string
  skills: Place[]
  agents: Place[]
  commands: Place[]
  servers: ServerConfig[]
  hooks: Hook[]
}
const IGNORED = ['.lsp.json', 'output-styles', 'workflows', 'themes', 'monitors', 'bin']
const INERT = ['$schema', 'name', 'displayName', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'metadata', 'icon', 'documentationUrl', 'supportUrl', 'privacyPolicyUrl', 'termsOfServiceUrl', 'skills', 'agents', 'commands', 'hooks', 'mcpServers']
const NAME = /^[A-Za-z0-9][\w.-]{0,63}$/

export function readPlugin(dir: string, report: Report, fallback = path.basename(dir)): PluginContent {
  const file = path.join(dir, '.claude-plugin/plugin.json')
  const m = readJson<Record<string, unknown>>(file) ?? {}
  if (!obj(m)) throw new Error(`${file}: not a JSON object`)
  const name = typeof m.name === 'string' ? m.name : fallback
  if (!NAME.test(name)) throw new Error(L(`插件名称不能用：${name}`, `This plugin name cannot be used: ${name}`))
  report.unsupported(file, m, INERT)
  for (const i of IGNORED) if (existsSync(path.join(dir, i))) report.warn(path.join(dir, i), 'this kind of plugin content is not supported and has no effect')

  const inside = (p: string): string | undefined => {
    const f = path.resolve(dir, p)
    if (!p.startsWith('.') || !isInside(dir, f)) report.warn(file, `path "${p}" is not inside the plugin and was ignored`)
    else if (!existsSync(f)) report.warn(file, `"${p}" does not exist`)
    else return f
    return undefined
  }
  const listed = (v: unknown): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : [v])
  /** Paths named in the manifest; commands and agents replace the default directory, skills add to it. */
  const places = (key: 'skills' | 'agents' | 'commands', adds: boolean): Place[] => {
    const own: string[] = []
    if (obj(m[key])) report.warn(file, `"${key}" as an object is not supported`)
    else
      for (const p of listed(m[key]))
        if (typeof p === 'string') {
          const f = inside(p)
          if (f) own.push(f)
        }
    const std = path.join(dir, key)
    if ((adds || m[key] === undefined) && existsSync(std)) own.unshift(std)
    return [...new Set(own)].map(d => ({ dir: d, scope: 'plugin' as const, plugin: name, root: dir }))
  }
  const vars = { CLAUDE_PLUGIN_ROOT: dir, CLAUDE_PLUGIN_DATA: path.join(BASE(), 'data', name) }
  const from = { source: file, scope: 'plugin' as const, pluginRoot: dir }
  const hooks: Hook[] = []
  const hookFile = (f: string) => {
    const j = readJson<Record<string, unknown>>(f)
    if (!obj(j?.hooks)) report.error(f, 'has no "hooks" object')
    else hooks.push(...parseHooks(j.hooks, { ...from, source: f }, report))
  }
  const std = path.join(dir, 'hooks/hooks.json')
  if (existsSync(std)) hookFile(std)
  for (const h of listed(m.hooks)) {
    if (typeof h === 'string') {
      const f = inside(h)
      if (f && f !== std) hookFile(f)
    } else hooks.push(...parseHooks(h, from, report))
  }
  const servers = new Map<string, ServerConfig>()
  const add = (source: string, raw: unknown) => {
    for (const s of readServers(source, 'plugin', report, { raw, prefix: `plugin:${name}`, vars })) servers.set(s.name, s)
  }
  const mcp = path.join(dir, '.mcp.json')
  if (existsSync(mcp)) add(mcp, readJson(mcp))
  for (const s of listed(m.mcpServers)) {
    if (typeof s !== 'string') add(file, s)
    else if (/^https?:|\.(mcpb|dxt)$/.test(s)) report.warn(file, `MCP bundle "${s}" is not supported`)
    else {
      const f = inside(s)
      if (f && f !== mcp) add(f, readJson(f))
    }
  }
  const skills = places('skills', true)
  // A plugin can be a single skill.
  if (!skills.length && m.skills === undefined && existsSync(path.join(dir, 'SKILL.md'))) skills.push({ dir, scope: 'plugin', plugin: name, root: dir })
  return {
    name, skills, hooks, agents: places('agents', false), commands: places('commands', false), servers: [...servers.values()],
    ...(typeof m.version === 'string' ? { version: m.version } : {}), ...(typeof m.description === 'string' ? { description: m.description } : {}),
  }
}

/** Contents of all plugins that are switched on. */
export function loadPlugins(report: Report): PluginParts {
  const out: PluginParts = { skills: [], agents: [], commands: [], servers: [], hooks: [] }
  for (const p of installed()) {
    if (!p.enabled) continue
    try {
      if (!existsSync(p.dir)) throw new Error('its files are missing; install it again')
      const c = readPlugin(p.dir, report, p.name)
      for (const k of ['skills', 'agents', 'commands', 'servers', 'hooks'] as const) (out[k] as unknown[]).push(...c[k])
      report.load('plugin', `${p.name}${p.version ? ` ${p.version}` : ''} (${p.commit.slice(0, 12)})`, p.source)
    } catch (e) {
      report.error(`plugin ${p.name}`, (e as Error).message)
    }
  }
  return out
}

/** Everything the plugin brings, for the question before it is installed. */
export async function pluginText(c: PluginContent, report: Report): Promise<string> {
  const [{ loadSkills }, { loadAgents }, { loadCommands }] = await Promise.all([import('../skills/index.ts'), import('../compat/agents.ts'), import('../compat/commands.ts')])
  // Only the plugin's own places: an empty workspace has none.
  const none = { cwd: c.name, root: c.name, isGit: false }
  const names = (m: Map<string, { name: string; description: string }>) => [...m.values()].map(x => `  /${x.name}  ${x.description.slice(0, 100)}`.replace('  /', '  '))
  const only = <T extends { scope: string }>(m: Map<string, T>) => new Map([...m].filter(([, v]) => v.scope === 'plugin'))
  const rows = (title: string, r: string[]) => (r.length ? [`${title}:`, ...r] : [])
  return [
    `${c.name}${c.version ? ` ${c.version}` : ''}${c.description ? ` — ${c.description}` : ''}`,
    ...rows('Skills', names(only(loadSkills(none, c.skills, report)))),
    ...rows(L('子 Agent', 'Sub-agents'), names(only(loadAgents(none, c.agents, report)))),
    ...rows(L('命令', 'Commands'), names(only(loadCommands(none, c.commands, report)))),
    ...rows(L('Hooks（会自动运行这些命令）', 'Hooks (these commands run by themselves)'), c.hooks.map(h => `  ${h.event}${h.matcher ? `(${h.matcher})` : ''}: ${[h.command, ...(h.args ?? [])].join(' ')}`)),
    ...rows(L('MCP 服务器（会启动这些程序）', 'MCP servers (these programs are started)'), c.servers.map(s => `  ${s.name}: ${describeServer(s.spec).replace(/\n/g, '\n    ')}`)),
  ].join('\n')
}

/** Refuses links that lead out of the plugin, and returns a hash over all files. */
function inspect(dir: string): string {
  const root = realpathSync(dir)
  const h = createHash('sha256')
  let files = 0
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const f = path.join(d, n)
      const st = lstatSync(f)
      if (st.isSymbolicLink() && !(existsSync(f) && isInside(root, realpathSync(f)))) throw new Error(L(`插件里的链接指向外部：${path.relative(dir, f)}`, `A link in the plugin leads outside: ${path.relative(dir, f)}`))
      if (st.isDirectory()) walk(f)
      else {
        if (++files > 20_000) throw new Error(L('插件里的文件太多', 'The plugin has too many files'))
        h.update(path.relative(dir, f)).update('\0')
        if (st.isFile()) h.update(readFileSync(f))
      }
    }
  }
  walk(dir)
  return h.digest('hex')
}

export interface Fetched {
  dir: string
  commit: string
  source: string
  sub?: string
  /** Removes the temporary copy. */
  drop(): void
}
const isLocal = (s: string): boolean => /^(\.{1,2}([/\\]|$)|[/\\~]|[A-Za-z]:[/\\])/.test(s) || (!/^[\w+.-]+:\/\/|^[\w.-]+@[\w.-]+:/.test(s) && existsSync(s))

/** Copies a plugin to a temporary place inside our own directory. Nothing in it runs. */
export async function fetchPlugin(source: string, o: { ref?: string; plugin?: string } = {}): Promise<Fetched> {
  mkdirSync(BASE(), { recursive: true, mode: 0o700 })
  const tmp = mkdtempSync(path.join(BASE(), 'tmp-'))
  const drop = () => rmSync(tmp, { recursive: true, force: true })
  try {
    const copy = path.join(tmp, 'src')
    let commit = ''
    if (isLocal(source)) {
      const { expandPath } = await import('../permission/paths.ts')
      source = expandPath(source, process.cwd())
      if (!statSync(source, { throwIfNoEntry: false })?.isDirectory()) throw new Error(L(`不是目录：${source}`, `Not a directory: ${source}`))
      if (o.ref) throw new Error(L('--ref 只用于 git 地址', '--ref is for git addresses only'))
      cpSync(source, copy, { recursive: true, verbatimSymlinks: true, filter: f => !['.git', 'node_modules'].includes(path.basename(f)) || f === source })
    } else {
      const url = /^[\w.-]+\/[\w.-]+$/.test(source) ? `https://github.com/${source}.git` : source
      if (!/^(https|ssh|file):\/\/|^[\w.-]+@[\w.-]+:/.test(url)) throw new Error(L(`不支持的地址：${source}`, `Unsupported address: ${source}`))
      if (o.ref?.startsWith('-')) throw new Error(`Bad ref: ${o.ref}`)
      const git = (args: string[], cwd = tmp) => exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never', ...args], { cwd, env: childEnv({ GIT_TERMINAL_PROMPT: '0' }), timeout: 180_000 }).catch((e: { stderr?: string; message: string }) => {
        throw new Error((e.stderr || e.message).trim().split('\n').slice(-3).join('\n'))
      })
      await git(['clone', '-q', '--no-checkout', '--', url, copy])
      const target = o.ref ? await git(['rev-parse', '--verify', '-q', `origin/${o.ref}^{commit}`], copy).catch(() => git(['rev-parse', '--verify', '-q', `${o.ref}^{commit}`], copy)).catch(() => {
        throw new Error(L(`没有这个分支、标签或 commit：${o.ref}`, `No such branch, tag or commit: ${o.ref}`))
      }) : await git(['rev-parse', 'HEAD'], copy)
      commit = target.stdout.trim()
      await git(['checkout', '-q', '--detach', commit], copy)
      rmSync(path.join(copy, '.git'), { recursive: true, force: true })
    }
    let dir = copy
    let sub: string | undefined
    const market = readJson<{ plugins?: { name?: string; source?: unknown }[]; metadata?: { pluginRoot?: string } }>(path.join(copy, '.claude-plugin/marketplace.json'))
    if (market && (o.plugin || !existsSync(path.join(copy, '.claude-plugin/plugin.json')))) {
      const all = (market.plugins ?? []).filter(p => typeof p.name === 'string')
      const p = o.plugin ? all.find(x => x.name === o.plugin) : all.length === 1 ? all[0] : undefined
      if (!p) throw new Error(L(`这是一个插件集合，请用 --plugin 指定：${all.map(x => x.name).join('、')}`, `This is a collection; choose with --plugin: ${all.map(x => x.name).join(', ')}`))
      if (typeof p.source !== 'string') throw new Error(L(`插件 ${p.name} 的文件不在这个仓库里，请直接安装它的地址：${JSON.stringify(p.source)}`, `The files of ${p.name} are not in this repository; install its own address: ${JSON.stringify(p.source)}`))
      sub = p.source.startsWith('.') ? p.source : path.posix.join(market.metadata?.pluginRoot ?? '.', p.source)
      dir = path.resolve(copy, sub)
      if (!isInside(copy, dir) || !existsSync(dir)) throw new Error(`Bad path in marketplace.json: ${sub}`)
    } else if (o.plugin) throw new Error(L('这里没有插件集合，不需要 --plugin', 'This is not a collection; --plugin is not needed'))
    const hash = inspect(dir)
    return { dir, commit: commit || hash, source, drop, ...(sub ? { sub } : {}) }
  } catch (e) {
    drop()
    throw e
  }
}

/** Puts a fetched plugin in place, replacing an older version of it. */
export function installPlugin(f: Fetched, c: PluginContent): Installed {
  const dir = path.join(BASE(), 'installed', c.name, f.commit.slice(0, 12))
  const old = installed().find(p => p.name === c.name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 })
  renameSync(f.dir, dir)
  f.drop()
  const p: Installed = { name: c.name, source: f.source, commit: f.commit, dir, installedAt: new Date().toISOString(), enabled: true, ...(f.sub ? { sub: f.sub } : {}), ...(c.version ? { version: c.version } : {}) }
  save(all => void (all[c.name] = p))
  if (old && old.dir !== dir) rmSync(old.dir, { recursive: true, force: true })
  return p
}
export function removePlugin(name: string): boolean {
  if (!installed().some(p => p.name === name)) return false
  save(all => void delete all[name])
  rmSync(path.join(BASE(), 'installed', name), { recursive: true, force: true })
  return true
}
export function enablePlugin(name: string, on: boolean): boolean {
  if (!installed().some(p => p.name === name)) return false
  save(all => void (all[name]!.enabled = on))
  return true
}
