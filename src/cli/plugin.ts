import { parseArgs } from 'node:util'
import { Report } from '../compat/sources.ts'
import { L } from '../core/i18n.ts'
import { enablePlugin, fetchPlugin, installed, installPlugin, pluginText, readPlugin, removePlugin } from '../hooks/plugins.ts'
import { UsageError } from './args.ts'
import { ask } from './provider.ts'

const say = (s = ''): void => void process.stdout.write(`${s}\n`)

async function install(argv: string[]): Promise<number> {
  let r
  try {
    r = parseArgs({ args: argv, allowPositionals: true, options: { ref: { type: 'string' }, plugin: { type: 'string' }, yes: { type: 'boolean', short: 'y' } } })
  } catch (e) {
    throw new UsageError((e as Error).message)
  }
  const { values: v, positionals } = r
  const source = positionals[0]
  if (!source) throw new UsageError(L('用法：hesperix plugin install <目录 | git 地址 | 用户/仓库> [--ref 分支或 commit] [--plugin 名称] [--yes]', 'Usage: hesperix plugin install <directory | git address | owner/repo> [--ref branch-or-commit] [--plugin name] [--yes]'))
  const f = await fetchPlugin(source, { ...(v.ref ? { ref: v.ref } : {}), ...(v.plugin ? { plugin: v.plugin } : {}) })
  try {
    const report = new Report()
    const c = readPlugin(f.dir, report)
    if (!c.skills.length && !c.agents.length && !c.commands.length && !c.hooks.length && !c.servers.length) throw new UsageError(L('这里没有可用的插件内容', 'There is no plugin content here that can be used'))
    // Shown with the variable instead of the temporary place.
    say((await pluginText(c, report)).replaceAll(f.dir, '${CLAUDE_PLUGIN_ROOT}'))
    for (const n of report.notes) if (n.level !== 'info') say(`! ${n.source.replaceAll(`${f.dir}/`, '')}: ${n.text}`)
    say(`\n${L('来源', 'Source')}: ${f.source}${f.sub ? ` (${f.sub})` : ''}\n${L('固定到', 'Pinned to')}: ${f.commit}`)
    const old = installed().find(p => p.name === c.name)
    if (old) say(L(`会替换已安装的 ${old.commit.slice(0, 12)}（来自 ${old.source}）`, `Replaces the installed ${old.commit.slice(0, 12)} (from ${old.source})`))
    if (!v.yes) {
      if (!process.stdin.isTTY) throw new UsageError(L('没有安装。确认无误后加 --yes 再运行一次', 'Nothing was installed. Run it again with --yes to accept'))
      if (!/^(y|yes|是)$/i.test(await ask(L('\n插件的 hooks 和 MCP 服务器会以你的身份运行。安装？[y/N] ', '\nHooks and MCP servers of the plugin run with your rights. Install? [y/N] ')))) return 1
    }
    installPlugin(f, c)
    say(L(`已安装 ${c.name}`, `Installed ${c.name}`))
    return 0
  } finally {
    f.drop()
  }
}

export async function pluginCommand(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv
  const need = (ok: boolean) => {
    if (!ok) throw new UsageError(L(`没有安装这个插件：${rest[0] ?? ''}`, `This plugin is not installed: ${rest[0] ?? ''}`))
  }
  switch (sub) {
    case undefined:
    case 'list': {
      const all = installed()
      if (!all.length) say(L('没有安装插件', 'No plugins are installed'))
      for (const p of all) say(`${p.name.padEnd(24)} ${(p.version ?? '').padEnd(10)} ${p.commit.slice(0, 12)}  ${p.enabled ? L('启用', 'on') : L('停用', 'off')}  ${p.source}${p.sub ? ` (${p.sub})` : ''}`)
      return 0
    }
    case 'install':
      return install(rest)
    case 'remove':
      need(!!rest[0] && removePlugin(rest[0]))
      say(L(`已删除 ${rest[0]}`, `Removed ${rest[0]}`))
      return 0
    case 'enable':
    case 'disable':
      need(!!rest[0] && enablePlugin(rest[0], sub === 'enable'))
      return 0
  }
  throw new UsageError(L(`未知子命令 ${sub}`, `Unknown subcommand ${sub}`))
}
