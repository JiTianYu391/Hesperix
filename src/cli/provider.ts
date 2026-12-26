import { emitKeypressEvents } from 'node:readline'
import { createInterface } from 'node:readline/promises'
import { loadConfig, loadCredentials, type ProviderEntry, saveCredential, updateConfig } from '../core/config.ts'
import { L, pick } from '../core/i18n.ts'
import { errorAdvice } from '../providers/errors.ts'
import { checkEndpoint, listModels, type ModelInfo } from '../providers/models.ts'
import { availableEndpoints, detectLocal, endpointAddress, envKey, loadPresets, resolveEndpoint } from '../providers/registry.ts'
import { UsageError } from './args.ts'
import { parseArgs } from 'node:util'

const say = (s = ''): void => void process.stdout.write(`${s}\n`)

/** Reads a line without showing it. */
function askSecret(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process
    stdout.write(question)
    let v = ''
    emitKeypressEvents(stdin)
    stdin.setRawMode(true)
    stdin.resume()
    const done = (f: () => void) => {
      stdin.off('keypress', on)
      stdin.setRawMode(false)
      stdin.pause()
      stdout.write('\n')
      f()
    }
    const on = (s: string | undefined, k: { name?: string; ctrl?: boolean }) => {
      if (k.ctrl && (k.name === 'c' || k.name === 'd')) done(() => reject(new UsageError(L('已取消', 'Cancelled'))))
      else if (k.name === 'return' || k.name === 'enter') done(() => resolve(v.trim()))
      else if (k.name === 'backspace') {
        if (v) stdout.write('\b \b')
        v = v.slice(0, -1)
      } else if (s && s >= ' ') {
        v += s
        stdout.write('•'.repeat(s.length))
      }
    }
    stdin.on('keypress', on)
  })
}

async function choose<T>(title: string, items: T[], label: (t: T) => string): Promise<T> {
  if (items.length === 1) return items[0]!
  say(`\n${title}`)
  items.forEach((t, i) => say(`  ${String(i + 1).padStart(2)}. ${label(t)}`))
  for (;;) {
    const n = Number(await ask(L('输入序号：', 'Number: ')))
    if (items[n - 1]) return items[n - 1]!
  }
}
export async function ask(q: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question(q)).trim()
  } finally {
    rl.close()
  }
}
const modelLine = (m: ModelInfo): string => `${m.label}${m.label === m.id ? '' : `  (${m.id})`}${m.context ? `  ${Math.round(m.context / 1000)}k` : ''}`

async function add(argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { id: { type: 'string' }, variant: { type: 'string' }, param: { type: 'string', multiple: true }, 'base-url': { type: 'string' }, protocol: { type: 'string' }, header: { type: 'string', multiple: true }, name: { type: 'string' }, 'key-stdin': { type: 'boolean' }, model: { type: 'string' }, 'skip-check': { type: 'boolean' } },
  })
  const tty = process.stdin.isTTY && process.stdout.isTTY
  const need = (what: string): never => {
    throw new UsageError(L(`非交互运行时需要 ${what}`, `${what} is required when not interactive`))
  }
  const { presets } = loadPresets()
  let presetId = positionals[0]
  if (!presetId) {
    if (!tty) need(L('厂商 ID', 'a vendor ID'))
    const local = new Set((await detectLocal()).map(p => p.id))
    const items = [...presets.map(p => ({ id: p.id, text: `${p.name}${envKey(p) ? L('  （环境变量里已有 key）', '  (key found in the environment)') : local.has(p.id) ? L('  （正在运行）', '  (running)') : ''}` })), { id: 'custom', text: L('自定义地址', 'Custom endpoint') }]
    presetId = (await choose(L('选择厂商', 'Choose a vendor'), items, x => x.text)).id
  }
  const entry: ProviderEntry = {}
  let id = v.id ?? presetId
  let keyUrl: string | undefined
  let key: string | undefined
  let needKey = true
  if (presetId === 'custom') {
    entry.name = v.name ?? (tty ? await ask(L('名称：', 'Name: ')) : need('--name'))
    entry.baseURL = v['base-url'] ?? (tty ? await ask('Base URL: ') : need('--base-url'))
    const p = v.protocol ?? (tty ? (await choose(L('协议', 'Protocol'), ['openai', 'anthropic'], x => (x === 'openai' ? L('OpenAI 兼容', 'OpenAI compatible') : L('Anthropic 兼容', 'Anthropic compatible')))) : need('--protocol'))
    if (p !== 'openai' && p !== 'anthropic') throw new UsageError('--protocol: openai | anthropic')
    entry.protocol = p
    id = v.id ?? (entry.name!.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'custom')
    if (!/^https?:\/\//.test(entry.baseURL!)) throw new UsageError(L('地址要以 http:// 或 https:// 开头', 'The address must start with http:// or https://'))
  } else {
    const preset = presets.find(p => p.id === presetId)
    if (!preset) throw new UsageError(L(`没有这个厂商：${presetId}。可用：${presets.map(p => p.id).join('、')}、custom`, `Unknown vendor ${presetId}. Available: ${presets.map(p => p.id).join(', ')}, custom`))
    const variant = v.variant ? preset.variants.find(x => x.id === v.variant) : tty && !v['key-stdin'] ? await choose(L('选择站点 / 套餐（key 不通用）', 'Choose a site or plan (keys are not interchangeable)'), preset.variants, x => `${pick(x.label)}  ${endpointAddress(x)}`) : preset.variants[0]
    if (!variant) throw new UsageError(L(`没有这个选项。可用：${preset.variants.map(x => x.id).join('、')}`, `Unknown variant. Available: ${preset.variants.map(x => x.id).join(', ')}`))
    if (variant.protocol === 'claude-agent' && v['key-stdin']) throw new UsageError(L('请用 claude auth login 登录', 'Use claude auth login'))
    entry.preset = preset.id
    if (variant !== preset.variants[0]) entry.variant = variant.id
    const params: Record<string, string> = Object.fromEntries((v.param ?? []).map(s => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]))
    for (const p of variant.params ?? []) if (!params[p.name] && !p.default) params[p.name] = tty ? await ask(`${pick(p.label)}: `) : need(`--param ${p.name}=…`)
    if (Object.keys(params).length) entry.params = params
    keyUrl = variant.keyUrl ?? preset.keyUrl
    const account = preset.id === 'openai' && variant.id === 'chatgpt'
    if (!v.id && preset.id === 'openai' && entry.variant) id = 'openai-' + entry.variant
    if (account && (v['key-stdin'] || v.header || v['base-url'])) throw new UsageError('ChatGPT login does not accept API keys, headers or custom endpoints')
    needKey = !account && !preset.keyless
    if (preset.keyNote && tty) say(pick(preset.keyNote))
    const e = envKey(preset)
    if (!account && e && !v['key-stdin']) {
      say(L(`使用环境变量 ${e.name} 里的 key`, `Using the key in ${e.name}`))
      needKey = false
    }
  }
  if (v.header) entry.headers = Object.fromEntries(v.header.map(h => [h.slice(0, h.indexOf(':')).trim(), h.slice(h.indexOf(':') + 1).trim()]))
  if (v['key-stdin']) {
    key = ''
    for await (const c of process.stdin) key += c
    key = key.trim()
  } else if (needKey) {
    if (!tty) need('--key-stdin')
    if (keyUrl) say(L(`获取 key：${keyUrl}`, `Get a key: ${keyUrl}`))
    key = await askSecret('API key: ')
  }
  const cfg = loadConfig()
  const endpoint = resolveEndpoint(id, entry, key || undefined)
  if (endpoint.chatgpt) {
    const { login } = await import('../providers/chatgpt.ts')
    await login(id, url => say(L('在本机浏览器中登录 ChatGPT：', 'Sign in to ChatGPT in a browser on this device:') + '\n' + url))
    // A temporary model-list failure must not strand a renewable session.
    updateConfig(c => void (c.providers[id] = entry))
  }
  if (!v['skip-check']) {
    say(L('正在验证…', 'Checking…'))
    const r = await checkEndpoint(endpoint, cfg)
    if (!r.ok) {
      const a = errorAdvice(r.error!, keyUrl)
      say(`✗ ${a.title}: ${r.error!.message}\n  ${a.hint}`)
      return 1
    }
    say(r.unverified ? L('这个地址没有模型列表接口，key 要到第一次对话时才能验证', 'This endpoint has no model list, so the key can only be verified by the first conversation') : L(`✓ 可用，${r.list!.models.filter(m => m.chat).length} 个对话模型`, `✓ Works, ${r.list!.models.filter(m => m.chat).length} chat models`))
  }
  if (!endpoint.chatgpt) updateConfig(c => void (c.providers[id] = entry))
  if (key) saveCredential(id, key)
  let model = v.model
  if (!model && tty) {
    const list = await listModels(endpoint, loadConfig()).catch(() => undefined)
    const chat = list?.models.filter(m => m.chat) ?? []
    model = chat.length ? (await choose(L('选择模型', 'Choose a model'), chat, modelLine)).id : await ask(L('模型 ID：', 'Model ID: '))
    if (!chat.length) updateConfig(c => void (c.manualModels[id] = [model!]))
  }
  if (model) updateConfig(c => void (c.model = { provider: id, id: model! }))
  say(L(`已保存 ${endpoint.name}${model ? ` · ${model}` : ''}`, `Saved ${endpoint.name}${model ? ` · ${model}` : ''}`))
  return 0
}

export async function providerCommand(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv
  const cfg = loadConfig()
  if (sub === 'add') return add(rest)
  if (sub === 'list' || sub === undefined) {
    const eps = availableEndpoints(cfg)
    const creds = loadCredentials()
    for (const e of eps) say(`${e.id.padEnd(16)} ${e.name.padEnd(24)} ${endpointAddress(e)}  ${e.chatgpt ? 'ChatGPT OAuth' : e.protocol === 'claude-agent' ? '' : creds[e.id] ? L('已存 key', 'key stored') : e.keyless ? L('不需要 key', 'no key needed') : L('环境变量', 'from environment')}${cfg.model?.provider === e.id ? `  ← ${cfg.model.id}` : ''}`)
    for (const id of Object.keys(cfg.providers)) if (!eps.some(e => e.id === id)) say(`${id.padEnd(16)} ${L('没有可用的 key', 'no key available')}`)
    if (!eps.length) say(L('还没有配置供应商。运行 hesperix provider add', 'No providers configured. Run hesperix provider add'))
    return 0
  }
  if (sub === 'test') {
    const eps = availableEndpoints(cfg).filter(e => !rest[0] || e.id === rest[0])
    if (!eps.length) throw new UsageError(L('没有可测试的供应商', 'There is no such provider to test'))
    let bad = 0
    for (const e of eps) {
      const r = await checkEndpoint(e, cfg)
      if (r.ok) say(`✓ ${e.id}  ${r.unverified ? L('没有模型列表接口，未能验证 key', 'no model list; key not verified') : L(`${r.list!.models.length} 个模型`, `${r.list!.models.length} models`)}`)
      else {
        bad++
        const a = errorAdvice(r.error!, e.keyUrl)
        say(`✗ ${e.id}  ${a.title}: ${r.error!.message}\n  ${a.hint}`)
      }
    }
    return bad ? 1 : 0
  }
  if (sub === 'remove') {
    const id = rest[0]
    if (!id || !(id in cfg.providers || id in loadCredentials())) throw new UsageError(L(`没有这个供应商：${id ?? ''}`, `No such provider: ${id ?? ''}`))
    if (cfg.providers[id]?.preset === 'openai' && cfg.providers[id]?.variant === 'chatgpt') await (await import('../providers/chatgpt.ts')).logout(id)
    updateConfig(c => {
      delete c.providers[id]
      if (c.model?.provider === id) delete c.model
    })
    saveCredential(id, null)
    say(L(`已删除 ${id}`, `Removed ${id}`))
    return 0
  }
  throw new UsageError(L(`未知子命令 ${sub}`, `Unknown subcommand ${sub}`))
}
