import { type ProviderEntry, saveCredential, updateConfig } from '../../core/config.ts'
import { L, pick } from '../../core/i18n.ts'
import { errorAdvice } from '../../providers/errors.ts'
import { checkEndpoint, listModels, type ModelInfo, type ModelList } from '../../providers/models.ts'
import { availableEndpoints, detectLocal, endpointAddress, type Endpoint, envKey, findPreset, loadPresets, resolveEndpoint } from '../../providers/registry.ts'
import type { Preset } from '../../providers/schema.ts'
import type { PickDialog, PickItem } from './dialogs.ts'
import { ago, count } from './format.ts'
import type { UI } from './ui.ts'

const REGION = { cn: () => L('国内', 'China'), global: () => L('国际', 'International'), local: () => L('本地', 'Local') }

/** Vendor → key → checked and saved. Returns the new provider's ID. */
export async function addProvider(ui: UI): Promise<string | null> {
  const local = detectLocal()
  const items = (running: Set<string>): PickItem<Preset | 'custom'>[] => [
    ...loadPresets().presets.map(p => {
      const e = envKey(p)
      return { value: p, label: p.name, group: REGION[p.region](), search: p.id, detail: p.variants[0]?.protocol === 'claude-agent' ? endpointAddress(p.variants[0]) : e ? L(`环境变量 ${e.name} 可用`, `${e.name} is set`) : p.region === 'local' ? (running.has(p.id) ? L('正在运行', 'running') : L('未检测到', 'not running')) : '' }
    }),
    { value: 'custom' as const, label: L('自定义', 'Custom'), group: L('其他', 'Other'), detail: L('OpenAI 或 Anthropic 兼容地址', 'OpenAI- or Anthropic-compatible endpoint') },
  ]
  let dialog: PickDialog<Preset | 'custom'> | undefined
  const choice = ui.pick<Preset | 'custom'>({ title: L('选择厂商', 'Choose a vendor'), items: items(new Set()), filter: true, note: L('选厂商 → 粘贴 key → 选模型', 'Vendor → paste key → choose model') })
  dialog = ui.dialog as PickDialog<Preset | 'custom'>
  void local.then(up => {
    dialog?.setItems(items(new Set(up.map(p => p.id))))
    ui.bump()
  })
  const p = await choice
  dialog = undefined
  if (!p) return null
  return p === 'custom' ? addCustom(ui) : addPreset(ui, p)
}

async function addPreset(ui: UI, p: Preset): Promise<string | null> {
  const entry: ProviderEntry = { preset: p.id }
  let v = p.variants[0]!
  if (p.variants.length > 1) {
    const i = await ui.pick({ title: p.name, note: p.keyNote ? pick(p.keyNote) : L('不同站点和套餐的 key 不通用', 'Keys are not interchangeable between sites and plans'), items: p.variants.map((x, n) => ({ value: n, label: pick(x.label), hint: endpointAddress(x) })) })
    if (i === null) return null
    v = p.variants[i]!
    if (i) entry.variant = v.id
  }
  for (const x of v.params ?? []) {
    const val = x.options ? await ui.pick({ title: pick(x.label), items: x.options.map(o => ({ value: o, label: o })) }) : await ui.prompt({ title: pick(x.label), ...(x.default ? { initial: x.default } : {}), check: s => (!s || (x.pattern && !new RegExp(x.pattern).test(s)) ? L('格式不对', 'Not in the expected format') : undefined) })
    if (val === null) return null
    entry.params = { ...entry.params, [x.name]: val }
  }
  const id = v === p.variants[0] ? p.id : `${p.id}-${v.id}`
  const env = envKey(p)
  const e = resolveEndpoint(id, entry)
  if (e.chatgpt) return signIn(ui, id, entry)
  if (env && (await ui.pick({ title: L(`在环境变量 ${env.name} 里找到了 key`, `Found a key in ${env.name}`), items: [{ value: true, label: L('直接使用', 'Use it') }, { value: false, label: L('输入另一个', 'Enter another one') }] }))) return check(ui, id, entry, undefined, e.keyUrl)
  if (p.keyless) return check(ui, id, entry, undefined, e.keyUrl)
  return askKey(ui, id, entry, e.keyUrl)
}

async function addCustom(ui: UI): Promise<string | null> {
  const name = await ui.prompt({ title: L('名称', 'Name'), placeholder: 'My API', check: s => (s ? undefined : L('不能为空', 'Required')) })
  if (!name) return null
  const baseURL = await ui.prompt({ title: 'Base URL', placeholder: 'https://api.example.com/v1', check: s => (/^https?:\/\/\S+$/.test(s) ? undefined : L('要以 http:// 或 https:// 开头', 'Must start with http:// or https://')) })
  if (!baseURL) return null
  const protocol = await ui.pick({ title: L('协议', 'Protocol'), items: [{ value: 'openai' as const, label: L('OpenAI 兼容', 'OpenAI compatible'), detail: '/chat/completions' }, { value: 'anthropic' as const, label: L('Anthropic 兼容', 'Anthropic compatible'), detail: '/v1/messages' }] })
  if (!protocol) return null
  const headers = await ui.prompt({ title: L('自定义请求头（可留空）', 'Extra headers (optional)'), placeholder: 'X-Team: a; X-Env: b', check: s => (s && !s.split(';').every(h => /^[\w-]+\s*:/.test(h.trim())) ? L('格式：名称: 值; 名称: 值', 'Format: Name: value; Name: value') : undefined) })
  if (headers === null) return null
  const entry: ProviderEntry = { name, baseURL, protocol, ...(headers ? { headers: Object.fromEntries(headers.split(';').map(h => [h.slice(0, h.indexOf(':')).trim(), h.slice(h.indexOf(':') + 1).trim()])) } : {}) }
  return askKey(ui, name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `custom-${Date.now().toString(36)}`, entry, undefined, true)
}

async function signIn(ui: UI, id: string, entry: ProviderEntry): Promise<string | null> {
  const { login } = await import('../../providers/chatgpt.ts')
  const ac = new AbortController()
  let page: ReturnType<UI['page']> | undefined
  try {
    await login(id, url => {
      page = ui.page('ChatGPT', L('请在本机浏览器中授权。浏览器没有打开时，请复制下方链接。Esc 取消。', 'Authorize on this device. If the browser did not open, copy the link below. Esc cancels.') + '\n\n' + url)
      page.copy = () => void ui.copy(url)
      void page.closed.then(() => ac.abort())
    }, ac.signal)
  } catch (e) {
    if (ac.signal.aborted) return null
    throw e
  } finally {
    page?.cancel()
  }
  ui.rt.config = updateConfig(c => void (c.providers[id] = entry))
  return id
}

async function askKey(ui: UI, id: string, entry: ProviderEntry, keyUrl: string | undefined, optional = false): Promise<string | null> {
  const key = await ui.prompt({ title: 'API key', mask: true, note: keyUrl ? L(`在这里获取：${keyUrl}`, `Get one at ${keyUrl}`) : optional ? L('不需要 key 就直接回车', 'Leave empty when no key is needed') : '', check: s => (s || optional ? undefined : L('粘贴 key 后回车', 'Paste the key, then Enter')) })
  if (key === null) return null
  return check(ui, id, entry, key || undefined, keyUrl)
}

/** Tries the key before saving anything, and explains what went wrong. */
async function check(ui: UI, id: string, entry: ProviderEntry, key: string | undefined, keyUrl: string | undefined): Promise<string | null> {
  ui.say(L('正在验证…', 'Checking…'), 20_000)
  const endpoint = resolveEndpoint(id, entry, key)
  const r = await checkEndpoint(endpoint, ui.rt.config)
  ui.toast = null
  if (!r.ok) {
    const a = errorAdvice(r.error!, keyUrl)
    const next = await ui.pick({
      title: `✗ ${a.title}`, note: `${r.error!.message.slice(0, 200)}\n${a.hint}`,
      items: [...(endpoint.chatgpt || endpoint.protocol === 'claude-agent' ? [] : [{ value: 'key', label: L('重新输入 key', 'Enter the key again') }]), { value: 'again', label: L('重试', 'Try again') }, { value: 'save', label: L('仍然保存', 'Save anyway') }, { value: 'no', label: L('取消', 'Cancel') }],
    })
    if (next === 'key') return askKey(ui, id, entry, keyUrl)
    if (next === 'again') return check(ui, id, entry, key, keyUrl)
    if (next !== 'save') return null
  } else ui.say(r.unverified ? L('没有模型列表接口，key 要到第一次对话时才能验证', 'No model list here; the key is verified by the first conversation') : L(`可用，共 ${r.list!.models.filter(m => m.chat).length} 个对话模型`, `Works: ${r.list!.models.filter(m => m.chat).length} chat models`))
  ui.rt.config = updateConfig(c => void (c.providers[id] = entry))
  if (key) saveCredential(id, key)
  return id
}

interface ModelRow {
  e: Endpoint
  m: ModelInfo
}
const MANUAL = 'manual'

/** Searchable list of all models, grouped by vendor. */
export async function chooseModel(ui: UI, only?: string): Promise<boolean> {
  const eps = ui.rt.endpoints().filter(e => !only || e.id === only)
  if (!eps.length) return false
  let hidden = true
  const lists = new Map<string, ModelList | Error | null>(eps.map(e => [e.id, null]))
  const items = (): PickItem<ModelRow | { e: Endpoint; m: typeof MANUAL }>[] =>
    eps.flatMap(e => {
      const l = lists.get(e.id)
      const status = l === null ? L(' · 正在获取…', ' · loading…') : l instanceof Error ? ` · ${l.message.slice(0, 60)}` : l!.stale ? L(` · ${ago(l!.fetchedAt)}的列表（刷新失败）`, ` · list from ${ago(l!.fetchedAt)} (refresh failed)`) : l!.origin === 'catalog' ? L(' · 参考列表', ' · reference list') : ''
      const group = e.name + status
      const rows: PickItem<ModelRow | { e: Endpoint; m: typeof MANUAL }>[] = l && !(l instanceof Error) ? l.models.filter(m => m.chat || !hidden).map(m => ({ value: { e, m }, label: m.label, group, hint: m.id, search: e.id, detail: m.tools === false ? L('不支持工具', 'no tool use') : '', right: m.context ? count(m.context) : L('未知', 'unknown') })) : []
      return [...rows, { value: { e, m: MANUAL }, label: L('手动输入模型 ID…', 'Enter a model ID…'), group, search: e.id }]
    })
  let dialog: PickDialog<any> | undefined
  const refresh = (force: boolean) => {
    for (const e of eps)
      void listModels(e, ui.rt.config, { force }).then(l => lists.set(e.id, l), (err: Error) => lists.set(e.id, err)).then(() => {
        if (!dialog) return
        const cur = dialog.current?.hint
        dialog.setItems(items())
        const want = cur ?? ui.rt.selected?.ref.id
        // Until the user picks something, stand on the model in use or the first one.
        const i = want ? dialog.visible.findIndex(x => x.hint === want) : -1
        const at = i >= 0 ? i : cur ? -1 : dialog.visible.findIndex(x => x.hint)
        if (at >= 0) dialog.index = at
        ui.bump()
      })
  }
  const p = ui.pick({
    title: L('选择模型', 'Choose a model'), items: items(), filter: true, note: ui.rt.switchCost() ?? L('右侧是上下文长度', 'Right column: context size'),
    keys: [
      { key: 'ctrl+r', label: L('Ctrl+R 刷新', 'Ctrl+R refresh'), run: () => {
        for (const e of eps) lists.set(e.id, null)
        dialog!.setItems(items())
        refresh(true)
      } },
      { key: 'ctrl+a', label: L('Ctrl+A 显示/隐藏非对话模型', 'Ctrl+A show/hide non-chat models'), run: () => {
        hidden = !hidden
        dialog!.setItems(items())
      } },
      { key: 'ctrl+e', label: L('Ctrl+E 改名', 'Ctrl+E rename'), run: it => {
        const row = it?.value as ModelRow | undefined
        if (!row || typeof row.m === 'string') return
        void ui.prompt({ title: L(`${row.m.id} 的显示名（留空恢复）`, `Display name for ${row.m.id} (empty to reset)`), initial: row.m.label }).then(v => {
          if (v === null) return
          ui.rt.config = updateConfig(c => {
            if (v) c.aliases[`${row.e.id}/${row.m.id}`] = v
            else delete c.aliases[`${row.e.id}/${row.m.id}`]
          })
          refresh(false)
        })
      } },
    ],
  })
  dialog = ui.dialog as PickDialog<any>
  refresh(false)
  const v = (await p) as ModelRow | { e: Endpoint; m: typeof MANUAL } | null
  dialog = undefined
  if (!v) return false
  let id: string
  if (v.m === MANUAL) {
    const typed = await ui.prompt({ title: L('模型 ID', 'Model ID'), check: s => (s ? undefined : L('不能为空', 'Required')) })
    if (!typed) return chooseModel(ui, only)
    id = typed
    ui.rt.config = updateConfig(c => void (c.manualModels[v.e.id] = [...new Set([...(c.manualModels[v.e.id] ?? []), typed])]))
  } else id = v.m.id
  const { notice } = await ui.rt.selectModel({ provider: v.e.id, id })
  ui.say(notice ?? L(`模型：${ui.rt.selected!.info.label}`, `Model: ${ui.rt.selected!.info.label}`))
  return true
}

/** /provider: the configured vendors and what can be done with them. */
export async function manageProviders(ui: UI): Promise<void> {
  for (;;) {
    const cfg = ui.rt.config
    const eps = availableEndpoints(cfg)
    const ids = [...new Set([...Object.keys(cfg.providers), ...eps.map(e => e.id)])]
    const v = await ui.pick<string>({
      title: L('供应商', 'Providers'),
      items: [...ids.map(id => {
        const e = eps.find(x => x.id === id)
        return { value: id, label: e?.name ?? findPreset(cfg.providers[id]?.preset ?? '')?.name ?? id, detail: e ? endpointAddress(e) : L('没有可用的 key', 'no key available'), ...(cfg.model?.provider === id ? { right: L('使用中', 'in use') } : {}) }
      }), { value: '+', label: L('添加供应商…', 'Add a provider…') }],
    })
    if (v === null) return
    if (v === '+') {
      const id = await addProvider(ui)
      if (id && (await chooseModel(ui, id))) return
      continue
    }
    const account = eps.find(e => e.id === v)?.chatgpt
    const act = await ui.pick({ title: v, items: [{ value: 'model', label: L('选择模型', 'Choose a model') }, ...(account ? [{ value: 'login', label: L('重新登录 ChatGPT', 'Sign in to ChatGPT again') }] : eps.find(e => e.id === v)?.protocol === 'claude-agent' ? [] : [{ value: 'key', label: L('更换 key', 'Replace the key') }]), { value: 'test', label: L('测试连接', 'Test the connection') }, { value: 'remove', label: account ? L('退出登录并移除', 'Sign out and remove') : L('删除', 'Remove') }] })
    if (act === 'model' && (await chooseModel(ui, v))) return
    if (act === 'login') await signIn(ui, v, cfg.providers[v]!)
    if (act === 'key') await askKey(ui, v, cfg.providers[v] ?? { preset: v }, eps.find(e => e.id === v)?.keyUrl)
    if (act === 'test') await check(ui, v, cfg.providers[v] ?? { preset: v }, undefined, undefined)
    if (act === 'remove' && (await ui.confirm(L(`删除 ${v}？保存的 key 会一起删除`, `Remove ${v} and its stored key?`)))) {
      if (ui.busy && ui.rt.selected?.ref.provider === v) {
        ui.say(L('任务中不能删除当前供应商', 'Cannot remove the active provider during a task'))
        continue
      }
      if (account) await (await import('../../providers/chatgpt.ts')).logout(v)
      if (ui.rt.selected?.ref.provider === v) ui.rt.selected = undefined
      ui.rt.config = updateConfig(c => {
        delete c.providers[v]
        if (c.model?.provider === v) delete c.model
      })
      saveCredential(v, null)
    }
  }
}

/** First start: gets from nothing to a usable model. */
export async function firstRun(ui: UI): Promise<void> {
  const ready = ui.rt.endpoints()
  if (ready.length) {
    ui.say(L(`已从环境变量找到：${ready.map(e => e.name).join('、')}`, `Found in the environment: ${ready.map(e => e.name).join(', ')}`), 6000)
    if (await chooseModel(ui)) return
  } else {
    const id = await addProvider(ui)
    if (id && (await chooseModel(ui, id))) return
  }
  ui.notice('info', L('还没有选择模型。用 /provider 添加供应商，用 /model 选模型。', 'No model yet. Add a vendor with /provider, choose a model with /model.'))
}
