import { parseArgs } from 'node:util'
import { mcpStatus } from '../compat/doctor.ts'
import { Report } from '../compat/sources.ts'
import { L } from '../core/i18n.ts'
import { readJson, writeJson } from '../core/paths.ts'
import { Runtime } from '../core/runtime.ts'
import { findWorkspace } from '../core/workspace.ts'
import { describeServer, kindOf, loadServers, readUserServers, saveUserServer, type ServerSpec, USER_MCP } from '../mcp/config.ts'
import { type Candidate, candidates, type Source, SOURCES, withoutSecrets } from '../mcp/import.ts'
import path from 'node:path'
import { UsageError } from './args.ts'
import { ask } from './provider.ts'

const say = (s = ''): void => void process.stdout.write(`${s}\n`)
const NAME = /^[\w.-]{1,64}$/

function options(argv: string[], options: NonNullable<Parameters<typeof parseArgs>[0]>['options']) {
  try {
    return parseArgs({ args: argv, allowPositionals: true, options: options! })
  } catch (e) {
    throw new UsageError((e as Error).message)
  }
}
const pairs = (all: unknown, sep: string): Record<string, string> | undefined => {
  const list = (all as string[] | undefined) ?? []
  if (!list.length) return undefined
  return Object.fromEntries(list.map(s => {
    const i = s.indexOf(sep)
    if (i < 1) throw new UsageError(L(`格式不对：${s}`, `Not understood: ${s}`))
    return [s.slice(0, i).trim(), s.slice(i + 1).trim()]
  }))
}

/** `mcp add name [options] -- command args…` or `mcp add name https://…` */
async function add(argv: string[]): Promise<number> {
  const cut = argv.indexOf('--')
  const { values: v, positionals } = options(cut < 0 ? argv : argv.slice(0, cut), { env: { type: 'string', short: 'e', multiple: true }, header: { type: 'string', short: 'H', multiple: true }, transport: { type: 'string', short: 't' }, scope: { type: 'string', short: 's' }, force: { type: 'boolean' } })
  const [name, ...rest] = positionals
  const target = [...rest, ...(cut < 0 ? [] : argv.slice(cut + 1))]
  if (!name || !target.length) throw new UsageError(L('用法：hesperix mcp add <名称> [-e K=V] -- 命令 参数…\n      hesperix mcp add <名称> [-H "K: V"] [-t http|sse] <网址>', 'Usage: hesperix mcp add <name> [-e K=V] -- command args…\n       hesperix mcp add <name> [-H "K: V"] [-t http|sse] <url>'))
  if (!NAME.test(name)) throw new UsageError(L('名称只能含字母、数字、点、横线和下划线', 'A name may contain letters, digits, dots, hyphens and underscores'))
  if (v.transport && !['http', 'sse', 'stdio'].includes(v.transport as string)) throw new UsageError('--transport: http | sse | stdio')
  if (v.scope && v.scope !== 'user' && v.scope !== 'project') throw new UsageError('--scope: user | project')
  const env = pairs(v.env, '=')
  const headers = pairs(v.header, ':')
  const web = /^https?:\/\//.test(target[0]!) && v.transport !== 'stdio'
  let spec: ServerSpec = web ? { type: (v.transport as string) ?? 'http', url: target[0]!, ...(headers ? { headers } : {}) } : { command: target[0]!, args: target.slice(1), ...(env ? { env } : {}) }
  if (v.scope === 'project') {
    const file = path.join(findWorkspace(process.cwd()).root, '.mcp.json')
    // This file is meant to be shared, so no secret may end up in it.
    const safe = withoutSecrets(name, spec)
    spec = safe.spec
    const j = readJson<{ mcpServers?: Record<string, unknown> }>(file) ?? {}
    if (j.mcpServers?.[name] && !v.force) throw new UsageError(L(`${name} 已存在，用 --force 覆盖`, `${name} exists already; use --force to replace it`))
    writeJson(file, { ...j, mcpServers: { ...j.mcpServers, [name]: spec } })
    tellSecrets(safe.secrets)
    say(L(`已写入 ${file}`, `Written to ${file}`))
  } else {
    if (readUserServers()[name] && !v.force) throw new UsageError(L(`${name} 已存在，用 --force 覆盖`, `${name} exists already; use --force to replace it`))
    saveUserServer(name, spec)
    say(L(`已写入 ${USER_MCP()}`, `Written to ${USER_MCP()}`))
  }
  return 0
}
function tellSecrets(secrets: Candidate['secrets']): void {
  for (const s of secrets) say(L(`  ! ${s.where} 里的明文密钥没有写入。请设置环境变量 ${s.variable}`, `  ! The secret in ${s.where} was not written. Set the environment variable ${s.variable}`))
}

async function importFrom(argv: string[]): Promise<number> {
  const { values: v, positionals: only } = options(argv, { from: { type: 'string' }, yes: { type: 'boolean', short: 'y' } })
  const from = v.from as Source
  if (!SOURCES.includes(from)) throw new UsageError(`--from ${SOURCES.join(' | ')}`)
  const { found, problems, files } = await candidates(from, findWorkspace(process.cwd()).root)
  if (!files.length) {
    say(L(`没有找到 ${from} 的 MCP 配置`, `No MCP configuration of ${from} was found`))
    return 1
  }
  for (const f of files) say(L(`读取 ${f}`, `Reading ${f}`))
  for (const p of problems) say(`  ✗ ${p}`)
  const mine = readUserServers()
  const chosen = found.filter((c, i) => c.state !== 'same' && (!only.length || only.includes(c.name)) && found.findIndex(x => x.name === c.name) === i)
  for (const c of found) if (c.state === 'same') say(L(`  = ${c.name} 已经有了，内容相同`, `  = ${c.name} is already there, unchanged`))
  if (!chosen.length) {
    say(L('没有需要导入的内容', 'Nothing to import'))
    return 0
  }
  for (const c of chosen) {
    say(`\n${c.state === 'new' ? L(`+ ${c.name}（新增）`, `+ ${c.name} (new)`) : L(`~ ${c.name}（替换现有的同名项）`, `~ ${c.name} (replaces the one you have)`)}`)
    if (c.state === 'different') for (const l of describeServer(mine[c.name] as ServerSpec).split('\n')) say(`  - ${l}`)
    for (const l of describeServer(c.spec).split('\n')) say(`  + ${l}`)
    tellSecrets(c.secrets)
  }
  if (!v.yes) {
    if (!process.stdin.isTTY) throw new UsageError(L('\n没有写入。确认无误后加 --yes 再运行一次', '\nNothing was written. Run it again with --yes to accept'))
    if (!/^(y|yes|是)$/i.test(await ask(L(`\n写入 ${USER_MCP()}？[y/N] `, `\nWrite to ${USER_MCP()}? [y/N] `)))) return 1
  }
  for (const c of chosen) saveUserServer(c.name, c.spec)
  say(L(`已导入 ${chosen.length} 个服务器`, `Imported ${chosen.length} servers`))
  return 0
}

async function list(): Promise<number> {
  const rt = new Runtime({ cwd: process.cwd(), ask: null, emit() {} })
  await rt.prepare()
  if (!rt.mcp) {
    say(L('没有配置 MCP 服务器', 'No MCP servers are configured'))
    return 0
  }
  await rt.mcp.settled(30_000)
  for (const s of rt.mcp.servers) say(`${s.config.name.padEnd(20)} ${mcpStatus(s.status)}${s.status === 'ready' ? ` · ${s.tools.length} ${L('个工具', 'tools')}` : ''}  ${kindOf(s.config.spec) === 'stdio' ? describeServer(s.config.spec).split('\n')[0] : s.config.spec.url}  (${s.config.source})${s.error ? `\n${s.error.replace(/^/gm, '    ')}` : ''}`)
  await rt.close()
  return 0
}

function remove(argv: string[]): number {
  const name = argv[0]
  if (name && name in readUserServers()) {
    saveUserServer(name, null)
    say(L(`已删除 ${name}`, `Removed ${name}`))
    return 0
  }
  const other = name && loadServers(findWorkspace(process.cwd()).root, [], new Report()).find(s => s.name === name)
  throw new UsageError(other ? L(`${name} 写在 ${other.source} 里，请直接编辑那个文件`, `${name} is defined in ${other.source}; edit that file`) : L(`没有这个服务器：${name ?? ''}`, `There is no such server: ${name ?? ''}`))
}

export async function mcpCommand(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv
  switch (sub) {
    case undefined:
    case 'list':
      return list()
    case 'add':
      return add(rest)
    case 'remove':
      return remove(rest)
    case 'import':
      return importFrom(rest)
  }
  throw new UsageError(L(`未知子命令 ${sub}`, `Unknown subcommand ${sub}`))
}
