import { BRAND } from '../../brand.ts'
import { type Config, loadCredentials, saveCredential, updateConfig } from '../../core/config.ts'
import { fileDiff } from '../../core/diff.ts'
import { L, setLang } from '../../core/i18n.ts'
import { childEnv, run } from '../../tools/process.ts'
import type { PickItem } from './dialogs.ts'
import { ago } from './format.ts'
import type { Command, UI } from './ui.ts'
import { agentsPanel, hooksPanel, mcpPanel, skillsPanel, tasksPanel } from './panels.ts'
import { addProvider, chooseModel, manageProviders } from './wizard.ts'

const KEYS = (): [string, string][] => [
  ['Enter / Shift+Enter', L('发送 / 换行（也可用 Alt+Enter、Ctrl+J 或行尾 \\）', 'send / new line (also Alt+Enter, Ctrl+J, or a trailing \\)')],
  ['Esc', L('中断；连按两次清空输入', 'interrupt; twice clears the input')],
  ['Ctrl+C', L('中断 / 清空 / 连按两次退出', 'interrupt / clear / twice to exit')],
  ['Shift+Tab', L('切换权限模式（bypass 无需确认）', 'switch permission mode (bypass skips confirmation)')],
  ['Ctrl+O', L('展开或收起最近的思考或工具结果', 'expand or collapse the latest thought or tool result')],
  ['PageUp / PageDown · Shift+↑↓', L('滚动对话', 'scroll the conversation')],
  ['Ctrl+Home / Ctrl+End', L('到顶部 / 回到底部', 'top / bottom')],
  ['↑ / ↓', L('移动光标，或翻看输入历史', 'move the cursor, or go through the history')],
  ['Alt+W', L(`让输入里的 ${BRAND.mode.name} 只当普通词`, `treat ${BRAND.mode.name} in the text as a plain word`)],
  ['Ctrl+L', L('重绘屏幕', 'redraw the screen')],
  ['@', L('引用文件', 'mention a file')],
]

export function builtinCommands(ui: UI): Command[] {
  const { rt } = ui
  const add = (name: string, description: string, f: Command['run'], o: Partial<Command> = {}): Command => ({ name, description, run: f, ...o })
  return [
    add('help', L('命令和按键', 'commands and keys'), () => { ui.page(L('帮助', 'Help'), `## ${L('命令', 'Commands')}\n${ui.commands.map(c => `- \`/${c.name}${c.args ? ` ${c.args}` : ''}\` — ${c.description}`).join('\n')}\n\n## ${L('按键', 'Keys')}\n${KEYS().map(([k, d]) => `- **${k}** — ${d}`).join('\n')}\n\n${L('鼠标：点击展开、选择和定位光标，左右键拖选松开复制，右键单击复制已有选区或光标下的词，滚轮滚动。按住 Shift（iTerm2 为 Option）可使用终端自己的选择。', 'Mouse: click to expand, choose and place the cursor, drag either button to copy, right-click to copy the selection or word, wheel to scroll. Hold Shift (Option in iTerm2) for the terminal\'s own selection.')}`) }, { busy: true }),
    add('provider', L('管理供应商和 key', 'manage vendors and keys'), () => manageProviders(ui), { busy: true }),
    add('model', L('选择模型', 'choose the model'), async () => {
      if (!rt.endpoints().length) {
        const id = await addProvider(ui)
        if (id) await chooseModel(ui, id)
      } else await chooseModel(ui)
    }, { busy: true }),
    add('effort', L('思考强度', 'thinking effort'), async a => {
      if (!a) return ui.slider()
      if (a === BRAND.mode.name) return ui.setSupercode(true)
      const i = rt.selected?.info
      if (!i) throw new Error(L('先选择一个模型', 'Choose a model first'))
      const all = [...(i.effort?.levels ?? []), ...(i.effort?.canDisable ? ['off'] : []), 'default']
      if (!all.includes(a)) throw new Error(L(`${i.label} 可用的档位：${all.join('、')}、${BRAND.mode.name}`, `Levels of ${i.label}: ${all.join(', ')}, ${BRAND.mode.name}`))
      const cost = rt.switchCost()
      ui.setSupercode(false)
      rt.setEffort(a === 'default' ? undefined : a)
      ui.say(`${L(`思考强度：${a}`, `Effort: ${a}`)}${cost ? ` · ${cost}` : ''}`)
    }, { busy: true, args: L('[档位]', '[level]') }),
    add(BRAND.mode.name, L('多 Agent 编排模式', 'multi-agent orchestration'), a => {
      if (a && a !== 'on' && a !== 'off') throw new Error(`/${BRAND.mode.name} [on|off]`)
      const on = a ? a === 'on' : !rt.supercode
      const cost = on === rt.supercode ? undefined : rt.switchCost()
      ui.setSupercode(on)
      if (cost) ui.notice('info', cost)
      ui.say(on ? L(`${BRAND.mode.name} 已开启，实际强度 ${rt.effectiveEffort() ?? '默认'}`, `${BRAND.mode.name} is on, effort ${rt.effectiveEffort() ?? 'default'}`) : L(`${BRAND.mode.name} 已关闭`, `${BRAND.mode.name} is off`))
    }, { busy: true, args: '[on|off]' }),
    add('resume', L('恢复以前的会话', 'resume an earlier session'), () => resumeSession(ui)),
    add('tasks', L('子 Agent：进度、展开、暂停、停止', 'sub-agents: progress, details, pause, stop'), () => tasksPanel(ui), { busy: true }),
    add('skills', L('查看和开关 skills', 'view and switch skills'), () => skillsPanel(ui), { busy: true }),
    add('mcp', L('MCP 服务器：状态、登录、开关', 'MCP servers: status, login, switches'), () => mcpPanel(ui), { busy: true }),
    add('hooks', L('查看和开关 hooks', 'view and switch hooks'), () => hooksPanel(ui), { busy: true }),
    add('agents', L('查看子 Agent', 'view sub-agents'), () => agentsPanel(ui), { busy: true }),
    add('doctor', L('加载了哪些配置、有什么问题', 'what was loaded, and what is wrong'), async () => { ui.page(L('诊断', 'Doctor'), (await import('../../compat/doctor.ts')).doctorText(rt)) }, { busy: true }),
    add('diff', L('查看未提交的改动', 'show uncommitted changes'), () => showDiff(ui), { busy: true }),
    add('compact', L('把对话压缩成摘要', 'summarise the conversation'), async a => {
      if (!rt.agent.messages.length) return ui.say(L('还没有对话', 'Nothing to compact yet'))
      await ui.working(async s => {
        await rt.agent.compact(s, a || undefined)
        return null
      })
    }, { args: L('[重点]', '[focus]') }),
    add('usage', L('token、缓存命中率和花费', 'tokens, cache hit rate and cost'), async () => { const { usageText } = await import('../../core/usage-text.ts'); ui.page(L('用量', 'Usage'), () => usageText(rt)).compact = true }, { busy: true }),
    add('clear', L('开始新对话', 'start a new conversation'), () => ui.clear()),
    add('config', L('设置', 'settings'), () => configure(ui), { busy: true }),
    add('upgrade', L('从 npm 更新并自动重启', 'update from npm and restart'), () => ui.upgrade(), { busy: true }),
    add('exit', L('退出', 'quit'), () => ui.o.onExit(0), { busy: true }),
  ]
}

export async function resumeSession(ui: UI): Promise<void> {
  const all = ui.rt.sessions().filter(s => s.id !== ui.rt.store.id)
  if (!all.length) return ui.say(L('这个项目还没有别的会话', 'There are no other sessions in this project'))
  const f = await ui.pick({ title: L('恢复会话', 'Resume a session'), filter: true, items: all.map(s => ({ value: s.file, label: s.title, right: ago(s.updated), hint: s.id })) })
  if (!f) return
  const s = ui.rt.resume(f)
  ui.showSession(s)
  if (s.model) await ui.rt.selectModel(s.model, { remember: false }).catch(e => ui.notice('warn', (e as Error).message))
}

async function showDiff(ui: UI): Promise<void> {
  const cwd = ui.rt.ws.root
  const git = (...a: string[]) => run('git', ['--no-pager', '-c', 'core.fsmonitor=false', '--no-optional-locks', ...a], { cwd, env: childEnv(), timeoutMs: 15_000 }).then(r => (r.code === 0 ? r.stdout : ''))
  if (!ui.rt.ws.isGit) return ui.say(L('这里不是 git 仓库', 'This is not a git repository'))
  const { readText } = await import('../../tools/files.ts')
  const files = []
  for (const n of (await git('status', '--porcelain', '-z', '--no-renames', '--untracked-files=all')).split('\0').filter(Boolean).slice(0, 200)) {
    const file = n.slice(3)
    const before = n.startsWith('??') ? '' : await git('show', `HEAD:${file}`)
    let after: string | null = null
    try {
      after = readText(`${cwd}/${file}`).text
    } catch (e) {
      if (!/not found/.test((e as Error).message)) continue
    }
    files.push(fileDiff(file, n.startsWith('??') || (!before && n[0] === 'A') ? null : before, after))
  }
  if (!files.length) return ui.say(L('没有未提交的改动', 'No uncommitted changes'))
  ui.page(L('未提交的改动', 'Diff'), { v: 0, kind: 'tool', id: 'diff', name: 'diff', label: L('未提交的改动', 'Uncommitted changes'), title: L(`${files.length} 个文件`, `${files.length} files`), state: 'done', t0: 0, open: true, result: { type: 'tool_result', id: 'diff', name: 'diff', text: '', display: { kind: 'diff', files } } })
}

export async function configure(ui: UI): Promise<void> {
  type Row = { id: string; label: string; show: (c: Config) => string; change: () => void | Promise<void> }
  const save = (f: (c: Config) => void) => void (ui.rt.config = updateConfig(f))
  const cycle = <T,>(v: T, all: T[]): T => all[(all.indexOf(v) + 1) % all.length]!
  const onOff = (b: boolean) => (b ? L('开', 'on') : L('关', 'off'))
  const rows: Row[] = [
    { id: 'theme', label: L('主题', 'Theme'), show: c => ({ auto: L('自动', 'auto'), dark: L('深色', 'dark'), light: L('浅色', 'light') })[c.theme ?? 'auto'], change: () => {
      save(c => void (c.theme = cycle(c.theme ?? 'auto', ['auto', 'dark', 'light'])))
      ui.applyTheme()
    } },
    { id: 'lang', label: L('语言', 'Language'), show: c => ({ zh: '中文', en: 'English', auto: L('跟随系统', 'system') })[c.language ?? 'auto'], change: () => {
      save(c => void (c.language = c.language === 'zh' ? 'en' : 'zh'))
      setLang(ui.rt.config.language!)
      ui.builtins = builtinCommands(ui)
    } },
    { id: 'thinking', label: L('思考内容', 'Thinking'), show: c => ({ collapsed: L('折叠', 'collapsed'), expanded: L('展开', 'expanded'), hidden: L('隐藏', 'hidden') })[c.thinking ?? 'collapsed'], change: () => save(c => void (c.thinking = cycle(c.thinking ?? 'collapsed', ['collapsed', 'expanded', 'hidden']))) },
    { id: 'mouse', label: L('鼠标', 'Mouse'), show: () => onOff(ui.mouse), change: () => ui.toggleMouse() },
    { id: 'animation', label: L('动画', 'Animation'), show: () => onOff(ui.animation), change: () => {
      ui.animation = !ui.animation
      save(c => void (c.animation = ui.animation))
    } },
    { id: 'mark', label: L(`${BRAND.mode.name} 标记`, `${BRAND.mode.name} mark`), show: c => c.modeMark ?? BRAND.mode.mark, change: () => save(c => void (c.modeMark = (c.modeMark ?? BRAND.mode.mark) === BRAND.mode.mark ? BRAND.mode.fallbackMark : BRAND.mode.mark)) },
    { id: 'compact', label: L('自动压缩上下文', 'Compact automatically'), show: c => onOff(c.autoCompact !== false), change: () => save(c => void (c.autoCompact = c.autoCompact === false)) },
    { id: 'search', label: L('联网搜索', 'Web search'), show: c => ({ auto: L('自动', 'auto'), vendor: L('当前厂商', 'current vendor'), off: L('关', 'off'), tavily: 'Tavily', brave: 'Brave', exa: 'Exa', kimi: 'Kimi', zhipu: L('智谱', 'Zhipu') })[c.search?.provider ?? 'auto'], change: () => searchSettings(ui) },
    { id: 'update', label: L('检查更新', 'Check for updates'), show: c => onOff(c.updateCheck !== false), change: () => save(c => void (c.updateCheck = c.updateCheck === false)) },
  ]
  const items = (): PickItem<Row>[] => rows.map(r => ({ value: r, label: r.label, right: r.show(ui.rt.config) }))
  await ui.pick<Row>({
    title: L('设置', 'Settings'), items: items(), note: L('Enter 或点击切换，Esc 关闭', 'Enter or click to change, Esc to close'),
    onEnter: (it, d) => {
      void Promise.resolve(it.value.change()).then(() => {
        d.setItems(items())
        ui.transcript.onChange()
        ui.bump()
      })
      return false
    },
  })
}

async function searchSettings(ui: UI): Promise<void> {
  const creds = loadCredentials()
  const has = (k: string) => (creds[`search:${k}`] ? L('已存 key', 'key stored') : '')
  const v = await ui.pick({
    title: L('联网搜索用哪个服务', 'Which service should web search use'),
    items: [
      { value: 'auto' as const, label: L('自动', 'Automatic'), detail: L('自己的 key → 当前厂商 → Exa 免费接口', 'your key → current vendor → Exa\'s free endpoint') },
      { value: 'vendor' as const, label: L('当前厂商自带的搜索', 'The current vendor\'s search') },
      { value: 'tavily' as const, label: 'Tavily', detail: has('tavily') || 'tavily.com' },
      { value: 'brave' as const, label: 'Brave Search', detail: has('brave') || 'brave.com/search/api' },
      { value: 'exa' as const, label: 'Exa', detail: has('exa') || 'exa.ai' },
      { value: 'off' as const, label: L('关闭', 'Off') },
    ],
  })
  if (!v) return
  if ((v === 'tavily' || v === 'brave' || v === 'exa') && !creds[`search:${v}`]) {
    const key = await ui.prompt({ title: `${v} API key`, mask: true, note: v === 'exa' ? L('留空则使用免费接口', 'Leave empty to use the free endpoint') : '', check: s => (s || v === 'exa' ? undefined : L('不能为空', 'Required')) })
    if (key === null) return
    if (key) saveCredential(`search:${v}`, key)
  }
  ui.rt.config = updateConfig(c => void (c.search = { ...c.search, provider: v }))
}
