import { L } from '../core/i18n.ts'
import type { Runtime } from '../core/runtime.ts'
import { displayPath } from '../permission/paths.ts'
import { VERSION } from '../version.ts'

const STATUS = (): Record<string, string> => ({ ready: L('已连接', 'connected'), connecting: L('连接中', 'connecting'), off: L('已关闭', 'off'), waiting: L('等待批准', 'not approved'), auth: L('需要登录', 'login required'), failed: L('失败', 'failed') })
export const mcpStatus = (s: string): string => STATUS()[s] ?? s

/** What was loaded, from where, what was replaced or ignored, and how the servers are doing. */
export function doctorText(rt: Runtime): string {
  const eco = rt.eco
  const at = (f: string) => displayPath(f, rt.ws.cwd)
  const out: string[] = [
    `# Doctor`,
    `- Hesperix ${VERSION} · Node ${process.versions.node} · ${process.platform} ${process.arch}`,
    `- ${L('目录', 'Directory')}: ${rt.ws.cwd}${rt.ws.root === rt.ws.cwd ? '' : ` (${L('仓库', 'repository')} ${rt.ws.root})`}`,
    `- ${L('信任', 'Trust')}: ${rt.trusted ? L('已信任这个项目', 'this project is trusted') : L('未信任：项目里的 MCP、hooks 和放行规则不生效', 'not trusted: MCP servers, hooks and allow rules of the project are inactive')}`,
    `- ${L('模型', 'Model')}: ${rt.selected ? `${rt.selected.endpoint.name} / ${rt.selected.ref.id}` : L('未选择', 'none')}`,
  ]
  const proxy = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy'].filter(key => process.env[key])
  if (proxy.length) out.push('- ' + L('已配置代理变量', 'Proxy settings') + ' · ' + proxy.join(', '))
  if (rt.agent.failures.length) {
    out.push('', '## ' + L('最近的请求失败', 'Recent request failures'))
    for (const f of rt.agent.failures.slice().reverse())
      out.push('- ' + L('第 ' + f.attempt + ' 次尝试', 'Attempt ' + f.attempt) + ' · ' + f.kind + (f.status ? ' · HTTP ' + f.status : '') + ' · ' + f.elapsed + ' ms')
  }
  if (!eco) return out.join('\n')
  const section = (title: string, rows: string[]) => out.push('', `## ${title}`, ...(rows.length ? rows.map(r => `- ${r}`) : [`- ${L('没有', 'none')}`]))
  const kind = (k: string) => eco.report.loaded.filter(x => x.kind === k).map(x => `${x.name} — \`${at(x.source)}\``)
  section(L('项目说明', 'Instructions'), kind('instructions'))
  section('Skills', kind('skill'))
  section(L('子 Agent', 'Sub-agents'), kind('agent'))
  section(L('命令', 'Commands'), kind('command'))
  section(L('插件', 'Plugins'), kind('plugin'))
  section('Hooks', eco.hooks.map(h => `${h.event}${h.matcher ? `(${h.matcher})` : ''}: \`${h.command}\` — ${h.on ? L('启用', 'on') : L('未启用', 'off')} — \`${at(h.source)}\``))
  section('MCP', (rt.mcp?.servers ?? []).map(s => `${s.config.name}: ${mcpStatus(s.status)}${s.status === 'ready' ? ` · ${s.tools.length} ${L('个工具', 'tools')} · ${s.era === 'modern' ? L('新版协议', 'current protocol') : L('旧版协议', 'legacy protocol')}` : ''}${s.error ? ` · ${s.error.split('\n')[0]}` : ''} — \`${at(s.config.source)}\``))
  section(L('设置文件', 'Settings files'), kind('settings'))
  const mark = { info: '·', warn: '⚠', error: '✗' }
  section(L('被覆盖、忽略或出错的内容', 'Replaced, ignored or broken'), eco.report.notes.map(n => `${mark[n.level]} \`${at(n.source)}\` ${n.text}`))
  return out.join('\n')
}
