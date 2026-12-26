import { askItem, askTrust } from './trust.ts'
import { mcpStatus } from '../../compat/doctor.ts'
import { updateConfig } from '../../core/config.ts'
import { L } from '../../core/i18n.ts'
import type { TaskInfo } from '../../core/tasks.ts'
import type { Hook } from '../../hooks/index.ts'
import type { Server } from '../../mcp/manager.ts'
import { displayPath } from '../../permission/paths.ts'
import type { PickItem } from './dialogs.ts'
import { count, duration } from './format.ts'
import type { UI } from './ui.ts'

const flip = (list: string[] | undefined, v: string): string[] => (list?.includes(v) ? list.filter(x => x !== v) : [...(list ?? []), v])
const from = (ui: UI, f: string): string => displayPath(f, ui.rt.ws.cwd)
const onOff = (on: boolean): string => (on ? L('开', 'on') : L('关', 'off'))

/** Asks for whatever is still missing before something from the project may run. */
async function mayRun(ui: UI, x: Parameters<UI['rt']['describe']>[0]): Promise<boolean> {
  const { rt } = ui
  if (x.scope !== 'project') return true
  if (!rt.trusted) {
    const { settings } = rt.eco!
    if (!(await askTrust(ui, rt.ws.root, [rt.describe(x)], settings.filter(s => s.scope === 'project').flatMap(s => s.permissions.allow)))) return false
    rt.grantTrust()
  }
  return rt.trust!.decision(x.key) === true || askItem(ui, rt.describe(x))
}

export async function skillsPanel(ui: UI): Promise<void> {
  const all = [...(ui.rt.eco?.skills.values() ?? [])]
  if (!all.length) return ui.say(L('没有找到 skill（.hesperix/skills、.agents/skills、.claude/skills）', 'No skills found (.hesperix/skills, .agents/skills, .claude/skills)'), 4000)
  let changed = false
  const off = () => new Set(ui.rt.config.disabledSkills)
  // Roughly four characters per token; only name and description are always in context.
  const cost = (s: (typeof all)[number]) => (s.auto ? Math.ceil((s.name.length + Math.min(1024, s.description.length) + 5) / 4) : 0)
  const items = (): PickItem<string>[] => all.map(s => ({ value: s.name, label: s.name, detail: s.description, right: `${s.auto ? `≈${cost(s)} tokens` : L('仅手动', 'manual only')} · ${onOff(!off().has(s.name))}`, hint: from(ui, s.file) }))
  const total = () => all.filter(s => !off().has(s.name)).reduce((n, s) => n + cost(s), 0)
  await ui.pick({
    title: `Skills · ${L(`目录约占 ${total()} tokens`, `the list takes about ${total()} tokens`)}`, items: items(), filter: true, note: L('Enter 开关', 'Enter switches on or off'),
    onEnter(it, d) {
      ui.rt.config = updateConfig(c => void (c.disabledSkills = flip(c.disabledSkills, it.value)))
      changed = true
      d.setItems(items())
      return false
    },
  })
  if (changed && (ui.busy || !ui.rt.refresh())) ui.say(L('停用立即生效；目录的变化从下一个对话开始', 'Switched-off skills stop working now; the list changes with the next conversation'), 4000)
}

export async function hooksPanel(ui: UI): Promise<void> {
  const all = ui.rt.eco?.hooks ?? []
  if (!all.length) return ui.say(L('没有配置 hooks', 'No hooks are configured'))
  const items = (): PickItem<Hook>[] => all.map(h => ({ value: h, group: h.event, label: h.matcher || '*', detail: h.command, right: onOff(h.on), hint: from(ui, h.source) }))
  await ui.pick<Hook>({
    title: 'Hooks', items: items(), note: L('Enter 开关', 'Enter switches on or off'),
    onEnter(it, d) {
      void toggle(it.value).then(() => {
        d.setItems(items())
        ui.bump()
      })
      return false
    },
  })
  async function toggle(h: Hook): Promise<void> {
    if (!h.on && !(await mayRun(ui, h))) return
    if (h.scope === 'project') await ui.rt.approve(h.key, !h.on)
    else {
      h.on = !h.on
      ui.rt.config = updateConfig(c => void (c.disabledHooks = h.on ? (c.disabledHooks ?? []).filter(k => k !== h.key) : [...(c.disabledHooks ?? []), h.key]))
    }
  }
}

export async function agentsPanel(ui: UI): Promise<void> {
  const own = [...(ui.rt.eco?.agents.values() ?? [])]
  const types = ui.rt.agentTypes()
  const v = await ui.pick({ title: L('子 Agent', 'Sub-agents'), items: types.map(t => {
    const a = own.find(x => x.name === t.name)
    return { value: t.name, label: t.name, detail: t.description, hint: a ? from(ui, a.file) : L('内置', 'built in') }
  }) })
  const a = own.find(x => x.name === v)
  if (a) ui.page(a.name, `## ${a.name}\n\`${from(ui, a.file)}\`\n\n${a.description}\n\n- ${L('工具', 'Tools')}: ${a.tools?.join(', ') ?? L('全部', 'all')}${a.disallowed.length ? ` − ${a.disallowed.join(', ')}` : ''}\n- ${L('模型', 'Model')}: ${a.model ?? L('同主 Agent', 'same as the main agent')}\n\n---\n\n${a.prompt}`)
}

export async function mcpPanel(ui: UI): Promise<void> {
  const m = ui.rt.mcp
  if (!m) return ui.say(L('没有配置 MCP 服务器。用 hesperix mcp add 或 mcp import 添加', 'No MCP servers. Add one with hesperix mcp add or mcp import'), 4000)
  const items = (): PickItem<string>[] => m.servers.map(s => ({ value: s.config.name, label: s.config.name, detail: s.status === 'ready' ? L(`${s.tools.length} 个工具`, `${s.tools.length} tools`) : (s.error?.split('\n')[0] ?? ''), right: mcpStatus(s.status), hint: from(ui, s.config.source) }))
  for (;;) {
    const name = await ui.pick({ title: L('MCP 服务器', 'MCP servers'), items: items(), live: items })
    const s = name ? m.get(name) : undefined
    if (!s) return
    await serverMenu(ui, s)
  }
}

async function serverMenu(ui: UI, s: Server): Promise<void> {
  const m = ui.rt.mcp!
  const { name } = s.config
  const remote = !!s.config.spec.url
  type Act = 'tools' | 'reconnect' | 'login' | 'logout' | 'off' | 'on'
  const running = s.status !== 'off' && s.status !== 'waiting'
  const act = await ui.pick<Act>({
    title: `${name} · ${mcpStatus(s.status)}`,
    note: [ui.rt.describe(s.config).detail, s.version, s.error].filter(Boolean).join('\n'),
    items: [
      ...(s.tools.length ? [{ value: 'tools' as const, label: L('查看工具', 'View tools') }] : []),
      ...(running ? [{ value: 'reconnect' as const, label: L('重新连接', 'Reconnect') }] : []),
      ...(running && remote ? [{ value: 'login' as const, label: L('登录', 'Log in') }, { value: 'logout' as const, label: L('退出登录', 'Log out') }] : []),
      running ? { value: 'off' as const, label: L('关闭', 'Switch off') } : { value: 'on' as const, label: L('启用', 'Switch on') },
    ],
  })
  switch (act) {
    case 'tools':
      await ui.page(name, `## ${name}\n${s.tools.map(t => `- **${t.name}** — ${(t.description ?? '').split('\n')[0]}`).join('\n')}`, false).closed
      return
    case 'reconnect':
      ui.say(L('正在连接…', 'Connecting…'))
      return m.reconnect(name)
    case 'off':
      ui.rt.config = updateConfig(c => void (c.disabledMcp = [...new Set([...(c.disabledMcp ?? []), name])]))
      return m.disable(name)
    case 'on':
      if (!(await mayRun(ui, s.config))) return
      ui.rt.config = updateConfig(c => void (c.disabledMcp = (c.disabledMcp ?? []).filter(x => x !== name)))
      if (s.config.scope === 'project') return ui.rt.approve(s.config.key, true)
      return m.reconnect(name)
    case 'logout':
      return m.logout(name)
    case 'login':
      return login(ui, name)
  }
}

async function login(ui: UI, name: string): Promise<void> {
  const ac = new AbortController()
  let pasted: (v: string | null) => void = () => {}
  const paste = new Promise<string | null>(r => {
    pasted = r
  })
  let asked: Promise<void> | undefined
  try {
    await ui.rt.mcp!.login(name, {
      signal: ac.signal, paste,
      show(url) {
        ui.print(`${L('在浏览器里完成登录。没有自动打开时，请复制这个地址：', 'Finish the login in your browser. If it did not open, copy this address:')}\n\n${url}`)
        asked ??= ui
          .prompt({ title: L(`登录 ${name}`, `Log in to ${name}`), note: L('浏览器在另一台机器上时，把登录后跳转到的完整地址粘贴到这里。否则等待即可，Esc 取消。', 'If the browser runs on another machine, paste the full address it ends up on. Otherwise just wait; Esc cancels.') })
          .then(v => (v ? pasted(v) : ac.abort()))
      },
    })
    ui.say(L(`${name} 已登录`, `Logged in to ${name}`))
  } finally {
    // The login may have finished without the box being used.
    const d = ui.dialog
    if (asked && d?.kind === 'prompt') d.cancel()
  }
}

const PHASES = (): Record<string, string> => ({ explore: L('探索', 'Explore'), work: L('执行', 'Work'), review: L('验证', 'Review') })
const MARKS: Record<TaskInfo['status'], string> = { queued: '○', running: '●', paused: '‖', done: '✓', failed: '✗', stopped: '■' }
const STATES = (): Record<TaskInfo['status'], string> => ({ queued: L('排队', 'queued'), running: L('运行中', 'running'), paused: L('已暂停', 'paused'), done: L('完成', 'done'), failed: L('失败', 'failed'), stopped: L('已停止', 'stopped') })
const spent = (t: TaskInfo): string => `${t.startedAt ? `${duration((t.endedAt ?? Date.now()) - t.startedAt)} · ` : ''}${count(t.usage.input + t.usage.output)} tokens`
const order = ['explore', 'work', 'review']

/** Every sub-agent, newest run first, grouped by phase. */
function taskRows(all: TaskInfo[]): PickItem<string>[] {
  const runs = [...new Set(all.map(t => t.run ?? ''))].reverse()
  return runs.flatMap(r => {
    const mine = all.filter(t => (t.run ?? '') === r)
    return [...new Set(mine.map(t => t.phase ?? ''))]
      .sort((a, b) => order.indexOf(a) - order.indexOf(b))
      .flatMap(p => {
        const part = mine.filter(t => (t.phase ?? '') === p)
        const over = part.filter(t => t.endedAt).length
        const group = r ? `${L('编排', 'Run')} ${r.slice(3)} · ${PHASES()[p] ?? p} ${over}/${part.length}` : L('单独的子 Agent', 'Single sub-agents')
        return part.map(t => ({ value: t.id, group, label: `${MARKS[t.status]} ${t.name}`, detail: t.endedAt ? (t.result ?? '').split('\n')[0]! : (t.activity ?? ''), right: `${STATES()[t.status]} · ${spent(t)}`, search: t.name }))
      })
  })
}

export async function tasksPanel(ui: UI): Promise<void> {
  const { tasks } = ui.rt
  if (!tasks.list.length) return ui.say(L('还没有子 Agent', 'No sub-agents yet'))
  const items = () => taskRows(tasks.list)
  const toggle = (t: TaskInfo | undefined) => t && (t.status === 'paused' ? tasks.resume(t.id) : tasks.pause(t.id))
  // Times go on while nothing else happens.
  const clock = setInterval(() => {
    if (tasks.active) ui.refreshLists()
  }, 1000)
  try {
    for (let at = 0; ; ) {
      const id = await ui.pick<string>({
        title: L('子 Agent', 'Sub-agents'), items: items(), live: items, initial: at,
        keys: [
          { key: 'p', label: L('p 暂停/继续', 'p pause/resume'), run: i => toggle(tasks.list.find(t => t.id === i?.value)) },
          { key: 'x', label: L('x 停止', 'x stop'), run: i => i && tasks.stop(i.value) },
          { key: 'X', label: L('X 全部停止', 'X stop all'), run: () => tasks.list.forEach(t => tasks.stop(t.id)) },
        ],
      })
      if (!id) return
      at = Math.max(0, items().findIndex(i => i.value === id))
      await taskDetails(ui, id)
    }
  } finally {
    clearInterval(clock)
  }
}

async function taskDetails(ui: UI, id: string): Promise<void> {
  const { tasks } = ui.rt
  const get = () => tasks.list.find(t => t.id === id)
  type Act = 'pause' | 'stop' | 'print' | 'log'
  const items = (): PickItem<Act>[] => {
    const t = get()
    if (!t) return []
    return [
      ...(t.status === 'running' || t.status === 'paused' ? [{ value: 'pause' as const, label: t.status === 'paused' ? L('继续', 'Resume') : L('暂停', 'Pause') }] : []),
      ...(t.endedAt ? [] : [{ value: 'stop' as const, label: L('停止', 'Stop') }]),
      { value: 'print', label: L('查看任务、过程和结果', 'View task, steps and result') },
      ...t.log.slice(-8).map(l => ({ value: 'log' as const, label: `  ${l}`, disabled: true })),
    ]
  }
  const t = get()
  if (!t) return
  const act = await ui.pick<Act>({ title: `${t.name}`, note: `${STATES()[t.status]} · ${spent(t)} · ${L(`${t.steps} 步`, `${t.steps} steps`)}`, items: items(), live: items })
  if (act === 'pause') get()?.status === 'paused' ? tasks.resume(id) : tasks.pause(id)
  else if (act === 'stop') tasks.stop(id)
  else if (act === 'print') await ui.page(t.name, () => `## ${t.name}\n${t.log.map(l => `- \`${l.replace(/`/g, "'")}\``).join('\n')}\n\n### ${L('结果', 'Result')}\n${t.result || L('还没有', 'none yet')}\n\n### ${L('任务', 'Task')}\n${t.prompt}`, false).closed
}
