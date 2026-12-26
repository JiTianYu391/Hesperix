import { readdirSync, readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Config, type ProviderEntry, loadCredentials } from '../core/config.ts'
import { L, pick } from '../core/i18n.ts'
import { userDir } from '../core/paths.ts'
import { type AdapterConfig, type Preset, presetSchema, type Variant, type VendorSearch } from './schema.ts'

/** A configured endpoint, ready to call. */
export interface Endpoint {
  /** Key in the user's config. */
  id: string
  name: string
  protocol: 'openai' | 'anthropic' | 'claude-agent'
  baseURL: string
  modelsURL: string
  modelsDocumented: boolean
  apiKey: string | undefined
  chatgpt?: boolean
  keyless: boolean
  headers: Record<string, string>
  adapter: AdapterConfig
  search?: VendorSearch
  modelsDev: string[]
  keyUrl?: string
}

function presetDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  for (const d of ['presets', '../presets', '../providers/presets']) {
    const p = path.join(here, d)
    if (existsSync(p)) return p
  }
  throw new Error('Provider presets are missing from this installation')
}

let cache: { presets: Preset[]; problems: string[] } | undefined
/** Bundled presets plus any JSON file in ~/.hesperix/providers (which may replace a bundled one). */
export function loadPresets(): { presets: Preset[]; problems: string[] } {
  if (cache) return cache
  const byId = new Map<string, Preset>()
  const problems: string[] = []
  for (const dir of [presetDir(), userDir('providers')]) {
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
      try {
        const p = presetSchema.parse(JSON.parse(readFileSync(path.join(dir, f), 'utf8')))
        byId.set(p.id, p)
      } catch (e) {
        problems.push(`${path.join(dir, f)}: ${(e as Error).message}`)
      }
    }
  }
  const order = { cn: 0, global: 1, local: 2 }
  cache = { presets: [...byId.values()].sort((a, b) => order[a.region] - order[b.region]), problems }
  return cache
}
export const resetPresets = (): void => {
  cache = undefined
}
export const findPreset = (id: string): Preset | undefined => loadPresets().presets.find(p => p.id === id)

/** Fills `{name}` placeholders; throws when one is missing or malformed. */
export function fillURL(v: Pick<Variant, 'baseURL' | 'params'>, params: Record<string, string> = {}): string {
  return v.baseURL.replace(/\{(\w+)\}/g, (_, name: string) => {
    const spec = v.params?.find(p => p.name === name)
    const val = params[name] || spec?.default
    if (!val) throw new Error(L(`缺少参数 ${name}`, `Missing parameter ${name}`))
    if (spec?.pattern && !new RegExp(spec.pattern).test(val)) throw new Error(L(`参数 ${name} 格式不对`, `Parameter ${name} is malformed`))
    return encodeURIComponent(val)
  })
}

const clean = (u: string): string => u.trim().replace(/\/+$/, '')

export function envKey(p: Preset): { name: string; value: string } | undefined {
  for (const name of p.env) {
    const value = process.env[name]?.trim()
    if (value) return { name, value }
  }
  return undefined
}

export const endpointAddress = (e: Pick<Endpoint, 'protocol' | 'baseURL'>): string =>
  e.protocol === 'claude-agent' ? L('本机登录', 'local login') : e.baseURL

function localAgent(id: string, name = 'Claude Agent', modelsDev = ['anthropic']): Endpoint {
  return { id, name, protocol: 'claude-agent', baseURL: 'local://claude-agent', modelsURL: '', modelsDocumented: false,
    apiKey: undefined, keyless: true, headers: {}, adapter: {}, modelsDev }
}

export function resolveEndpoint(id: string, entry: ProviderEntry, key?: string): Endpoint {
  if (!entry.preset && entry.protocol === 'claude-agent') return localAgent(id, entry.name)
  if (!entry.preset) {
    const stored = key ?? loadCredentials()[id]
    if (!entry.baseURL || !entry.protocol) throw new Error(L(`供应商 ${id} 缺少 baseURL 或 protocol`, `Provider ${id} has no baseURL or protocol`))
    const base = clean(entry.baseURL)
    const anthropic = entry.protocol === 'anthropic'
    // The Anthropic SDK appends /v1 itself.
    const baseURL = anthropic ? base.replace(/\/v1$/, '') : base
    return {
      id, name: entry.name ?? id, protocol: entry.protocol, baseURL, modelsURL: `${baseURL}${anthropic ? '/v1' : ''}/models`, modelsDocumented: false,
      apiKey: stored, keyless: !stored, headers: entry.headers ?? {}, modelsDev: [],
      adapter: anthropic ? { auth: 'bearer', thinking: 'omit' } : { reasoningFields: ['reasoning_content', 'reasoning'], replayReasoning: 'reasoning_content', effortParam: 'reasoning_effort' },
    }
  }
  const p = findPreset(entry.preset)
  if (!p) throw new Error(L(`没有名为 ${entry.preset} 的预设`, `No preset named ${entry.preset}`))
  if (entry.preset === 'openai' && entry.variant === 'chatgpt') {
    if (entry.baseURL || entry.headers || key) throw new Error('ChatGPT login requires the official OpenAI endpoint without custom credentials')
    const baseURL = 'https://api.openai.com/v1'
    return { id, name: 'OpenAI · ChatGPT', protocol: 'openai', chatgpt: true, baseURL, modelsURL: baseURL + '/models',
      modelsDocumented: true, apiKey: undefined, keyless: true, headers: {}, modelsDev: ['openai'],
      adapter: { responses: true, routeByPrefix: true, preservePrefix: true, cacheMinutes: 30, effortParam: 'reasoning.effort' } }
  }
  const v = p.variants.find(v => v.id === entry.variant) ?? p.variants[0]!
  if (v.protocol === 'claude-agent') return localAgent(id, p.name, v.modelsDev ?? p.modelsDev)
  const baseURL = clean(entry.baseURL ?? fillURL(v, entry.params))
  const modelsURL = new URL(v.models.url ?? `${baseURL}${v.models.path ?? '/models'}`)
  for (const [k, val] of Object.entries(v.models.query ?? {})) modelsURL.searchParams.set(k, val)
  const keyUrl = v.keyUrl ?? p.keyUrl
  return {
    id, name: p.variants.length > 1 && v !== p.variants[0] ? `${p.name} · ${pick(v.label)}` : p.name, protocol: v.protocol, baseURL, modelsURL: modelsURL.href,
    modelsDocumented: v.models.documented !== false, apiKey: key ?? loadCredentials()[id] ?? envKey(p)?.value, keyless: !!p.keyless,
    headers: entry.headers ?? {}, adapter: v.adapter, modelsDev: v.modelsDev ?? p.modelsDev,
    ...(v.search ? { search: v.search } : {}), ...(keyUrl ? { keyUrl } : {}),
  }
}

/** Configured providers first, then presets whose key is already in the environment. */
export function availableEndpoints(cfg: Config): Endpoint[] {
  const out: Endpoint[] = []
  const seen = new Set<string>()
  for (const [id, entry] of Object.entries(cfg.providers)) {
    try {
      const e = resolveEndpoint(id, entry)
      if (e.apiKey || e.keyless) out.push(e)
      // Additional OpenAI modes must not hide the default OPENAI_API_KEY endpoint.
      if (entry.preset && !(entry.preset === 'openai' && entry.variant && entry.variant !== 'api')) seen.add(entry.preset)
    } catch {
      // A broken entry is reported by /doctor; it must not hide the others.
    }
  }
  for (const p of loadPresets().presets) if (!(p.id in cfg.providers) && !seen.has(p.id) && envKey(p)) out.push(resolveEndpoint(p.id, { preset: p.id }))
  return out
}

/** Checks which local servers answer. */
export async function detectLocal(timeoutMs = 600): Promise<Preset[]> {
  const locals = loadPresets().presets.filter(p => p.region === 'local' && p.variants[0]?.protocol !== 'claude-agent')
  const up = await Promise.all(
    locals.map(p =>
      fetch(resolveEndpoint(p.id, { preset: p.id }).modelsURL, { signal: AbortSignal.timeout(timeoutMs) }).then(r => r.ok, () => false),
    ),
  )
  return locals.filter((_, i) => up[i])
}

/** Names of every environment variable that may hold a model key. */
export const secretEnvNames = (): string[] => [...new Set(loadPresets().presets.flatMap(p => p.env))]
