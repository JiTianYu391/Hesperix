import { env } from '../brand.ts'
import { type Config, refKey } from '../core/config.ts'
import { readJson, userDir, writeJson } from '../core/paths.ts'
import { type EffortInfo, effortFromApi, effortFromModelsDev, resolveEffort } from './effort.ts'
import { classifyError, classifyStatus, ProviderError } from './errors.ts'
import { displayNames } from './model-name.ts'
import type { Endpoint } from './registry.ts'

/** USD per million tokens. */
export interface Rates {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
}
export interface Price extends Rates {
  /** Other rates for prompts longer than `over` tokens. */
  tiers?: (Rates & { over: number })[]
}
export interface ModelInfo {
  id: string
  /** Display name; never sent anywhere. */
  label: string
  context?: number
  maxOutput?: number
  tools?: boolean
  images?: boolean
  chat: boolean
  effort?: EffortInfo
  thinkingTypes?: string[]
  price?: Price
}
export interface ModelList {
  models: ModelInfo[]
  fetchedAt: number
  /** The live request failed and this is an older copy. */
  stale?: { error: ProviderError }
  /** Where the IDs came from; `catalog` means models.dev or typed by hand. */
  origin: 'api' | 'catalog'
}

type Raw = Record<string, unknown>
const TTL = 24 * 3600_000
const num = (...v: unknown[]): number | undefined => v.find((x): x is number => typeof x === 'number' && x > 0)
const obj = (v: unknown): Raw | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : undefined)

export function authHeaders(e: Endpoint): Record<string, string> {
  if (!e.apiKey) return {}
  if (e.protocol === 'anthropic' && (e.adapter.auth ?? 'x-api-key') === 'x-api-key') return { 'x-api-key': e.apiKey }
  return { authorization: `Bearer ${e.apiKey}` }
}

/** Reads every page of the vendor's model list. */
export async function fetchModelList(e: Endpoint, signal?: AbortSignal): Promise<Raw[]> {
  if (e.protocol === 'claude-agent') {
    const { probeClaudeAgent } = await import('./claude-agent.ts')
    return (await probeClaudeAgent(signal)).models
  }
  if (e.chatgpt) {
    const { accountModels } = await import('./chatgpt.ts')
    return accountModels(e.id, signal)
  }
  const out: Raw[] = []
  const seen = new Set<string>()
  let url: URL | undefined = new URL(e.modelsURL)
  if (e.protocol === 'anthropic' && !url.searchParams.has('limit') && e.modelsURL.includes('/v1/models')) url.searchParams.set('limit', '1000')
  for (let page = 0; url && page < 50; page++) {
    let res: Response
    try {
      const timeout = AbortSignal.timeout(20_000)
      res = await fetch(url, {
        headers: { accept: 'application/json', ...(e.protocol === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}), ...authHeaders(e), ...e.headers },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
    } catch (err) {
      if (signal?.aborted) throw new ProviderError('aborted', 'aborted')
      throw (err as Error).name === 'TimeoutError' ? new ProviderError('network', 'timed out') : classifyError(err)
    }
    const text = await res.text()
    if (!res.ok) throw classifyStatus(res.status, text)
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      throw new ProviderError('address', 'The server did not return JSON')
    }
    const o = obj(body)
    const list = Array.isArray(body) ? body : (o?.data ?? o?.models)
    if (!Array.isArray(list)) throw new ProviderError('address', 'The response is not a model list')
    let fresh = 0
    for (const m of list) {
      const r = obj(m)
      const id = r && (typeof r.id === 'string' ? r.id : typeof r.key === 'string' ? r.key : undefined)
      if (!r || !id || seen.has(id)) continue
      seen.add(id)
      fresh++
      out.push({ ...r, id })
    }
    const next: URL = new URL(url)
    const token = o?.next_page_token ?? o?.nextPageToken
    if (o?.has_more === true && typeof o.last_id === 'string') next.searchParams.set(e.protocol === 'anthropic' ? 'after_id' : 'after', o.last_id)
    else if (typeof token === 'string' && token) next.searchParams.set('page_token', token)
    else break
    url = fresh ? next : undefined
  }
  return out
}

const NOT_CHAT = /(^|[-_/.])(embed(ding)?s?|bge|gte|e5|m3e|rerank(er)?|tts|asr|stt|whisper|transcri(be|ption)|speech|audio|realtime|moderation|guard|image|imagen|dall-?e|flux|sdxl?|stable-diffusion|wanx?|video|sora|veo|kling|seedream|seedance|hailuo|music|ocr|cogview|cogvideox?|kolors|live|babbage|davinci)([-_/.\d]|$)/i

function isChat(m: Raw, dev: Raw | undefined): boolean {
  const type = String(m.type ?? m.sub_type ?? '').toLowerCase()
  if (type === 'embedding' || type === 'embeddings' || type === 'image' || type === 'audio' || type === 'reranker') return false
  const caps = obj(m.capabilities)
  if (typeof caps?.completion_chat === 'boolean') return caps.completion_chat
  const out = (obj(m.architecture)?.output_modalities ?? m.output_modalities ?? obj(dev?.modalities)?.output) as unknown
  if (Array.isArray(out) && out.length) return out.includes('text') && !NOT_CHAT.test(String(m.id))
  return !NOT_CHAT.test(String(m.id))
}

const rate = (v: unknown, scale = 1): number | undefined => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : typeof v === 'number' ? v : Number.NaN
  // Routers publish -1 for "it depends".
  return Number.isFinite(n) && n >= 0 ? Number((n * scale).toPrecision(8)) : undefined
}
function rates(input?: number, output?: number, cacheRead?: number, cacheWrite?: number): Rates | undefined {
  // Some lists publish 0 for "does not apply".
  return input === undefined || output === undefined ? undefined : { input, output, ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheWrite ? { cacheWrite } : {}) }
}
/** Prices from the vendor's own list (per token), else from models.dev (per million). */
function priceOf(m: Raw, dev: Raw | undefined): Price | undefined {
  const own = obj(m.pricing)
  if (own && typeof own.prompt === 'string') {
    const of = (p: Raw) => rates(rate(p.prompt, 1e6), rate(p.completion, 1e6), rate(p.input_cache_read, 1e6), rate(p.input_cache_write, 1e6))
    const base = of(own)
    const tiers = (Array.isArray(own.overrides) ? own.overrides : []).flatMap(o => {
      const r = obj(o) && of({ ...own, ...(o as Raw) })
      return r && typeof (o as Raw).min_prompt_tokens === 'number' ? [{ ...r, over: (o as { min_prompt_tokens: number }).min_prompt_tokens }] : []
    })
    return base && { ...base, ...(tiers.length ? { tiers } : {}) }
  }
  const c = obj(dev?.cost)
  if (!c) return undefined
  const of = (p: Raw) => rates(rate(p.input), rate(p.output), rate(p.cache_read), rate(p.cache_write))
  const base = of(c)
  const tiers = (Array.isArray(c.tiers) ? c.tiers : []).flatMap(o => {
    const r = obj(o) && of(o as Raw)
    const t = obj(obj(o)?.tier)
    return r && t?.type === 'context' && typeof t.size === 'number' ? [{ ...r, over: t.size }] : []
  })
  return base && { ...base, ...(tiers.length ? { tiers } : {}) }
}

function images(m: Raw, dev: Raw | undefined): boolean | undefined {
  const caps = obj(m.capabilities)
  const a = obj(caps?.image_input)?.supported ?? caps?.vision ?? m.supports_image_in
  if (typeof a === 'boolean') return a
  const inp = (obj(m.architecture)?.input_modalities ?? m.input_modalities ?? obj(dev?.modalities)?.input) as unknown
  return Array.isArray(inp) ? inp.includes('image') : undefined
}

function toolSupport(m: Raw, dev: Raw | undefined): boolean | undefined {
  const caps = obj(m.capabilities)
  if (typeof caps?.function_calling === 'boolean') return caps.function_calling
  if (typeof caps?.trained_for_tool_use === 'boolean') return caps.trained_for_tool_use
  if (Array.isArray(m.supported_parameters)) return m.supported_parameters.includes('tools')
  return typeof dev?.tool_call === 'boolean' ? dev.tool_call : undefined
}

/** Normalises raw entries: vendor fields first, then models.dev, then the user's overrides. */
export function describeModels(e: Endpoint, raw: Raw[], catalog: Record<string, Raw>, cfg: Pick<Config, 'aliases' | 'modelOverrides' | 'defaultEffort' | 'defaultContext'>): ModelInfo[] {
  const strip = e.adapter.stripModelPrefix
  const items = raw.map(m => ({ m, id: strip && String(m.id).startsWith(strip) ? String(m.id).slice(strip.length) : String(m.id) }))
  const aliases: Record<string, string> = {}
  for (const { id } of items) {
    const a = cfg.aliases[refKey({ provider: e.id, id })] ?? cfg.aliases[id]
    if (a) aliases[id] = a
  }
  const labels = displayNames(items.map(({ m, id }) => ({ id, name: [m.display_name, m.name].find((x): x is string => typeof x === 'string' && x.length > 0) })), aliases)
  return items.map(({ m, id }) => {
    const dev = catalog[id] ?? catalog[id.split('/').pop()!] ?? (typeof m.resolvedModel === 'string' ? catalog[m.resolvedModel] : undefined)
    const limit = obj(dev?.limit)
    const over = cfg.modelOverrides[refKey({ provider: e.id, id })] ?? {}
    const context = over.context ?? num(m.context_window, m.context_length, m.max_context_length, m.max_input_tokens, m.max_model_len, limit?.context) ?? cfg.defaultContext ?? 262144
    const maxOutput = over.maxOutput ?? num(m.max_output_tokens, e.protocol === 'anthropic' ? m.max_tokens : undefined, obj(m.top_provider)?.max_completion_tokens, limit?.output)
    const effort = resolveEffort(effortFromApi(m), dev && m.supportsEffort !== false ? effortFromModelsDev(dev) : undefined, over.effort, cfg.defaultEffort !== false)
    const types = obj(obj(obj(m.capabilities)?.thinking)?.types)
    const tools = toolSupport(m, dev)
    const img = images(m, dev)
    const price = over.price ?? (e.chatgpt ? undefined : priceOf(m, dev))
    return {
      id, label: labels.get(id)!, chat: isChat({ ...m, id }, dev),
      ...(context ? { context } : {}), ...(maxOutput ? { maxOutput } : {}), ...(tools !== undefined ? { tools } : {}), ...(img !== undefined ? { images: img } : {}), ...(effort ? { effort } : {}), ...(price ? { price } : {}),
      ...(types ? { thinkingTypes: Object.entries(types).filter(([, v]) => obj(v)?.supported === true).map(([k]) => k) } : {}),
    }
  })
}

const MODELS_DEV = 'https://models.dev/api.json'
const devFile = () => userDir('cache', 'models-dev.json')
interface DevCache {
  /** 2: with prices. */
  v?: number
  fetchedAt: number
  providers: Record<string, Record<string, Raw>>
}

/** Public metadata from models.dev, trimmed to the fields used here and cached for a day. */
export async function loadCatalog(ids: string[], force = false): Promise<Record<string, Raw>> {
  if (!ids.length) return {}
  let c: DevCache | undefined
  try {
    c = readJson<DevCache>(devFile())
  } catch {
    c = undefined
  }
  if (force || !c || c.v !== 2 || Date.now() - c.fetchedAt > TTL) {
    try {
      const res = await fetch(env('MODELS_DEV_URL') ?? MODELS_DEV, { signal: AbortSignal.timeout(8000) })
      if (res.ok) {
        const all = (await res.json()) as Record<string, { models?: Record<string, Raw> }>
        const keep = ['id', 'name', 'limit', 'tool_call', 'reasoning_options', 'modalities', 'status', 'cost']
        c = { v: 2, fetchedAt: Date.now(), providers: {} }
        for (const [pid, p] of Object.entries(all)) {
          const out: Record<string, Raw> = {}
          for (const [mid, m] of Object.entries(p.models ?? {})) out[mid] = Object.fromEntries(keep.filter(k => k in m).map(k => [k, m[k]]))
          c.providers[pid] = out
        }
        writeJson(devFile(), c)
      }
    } catch {
      // Metadata is optional: without it values show as unknown.
    }
  }
  return Object.assign({}, ...ids.map(id => c?.providers[id] ?? {})) as Record<string, Raw>
}

interface ListCache {
  fetchedAt: number
  baseURL: string
  raw: Raw[]
}
const cacheFile = (e: Endpoint) => userDir('cache', 'models', `${e.id.replace(/[^\w.-]/g, '_')}.json`)

export async function listModels(e: Endpoint, cfg: Config, o: { force?: boolean; signal?: AbortSignal } = {}): Promise<ModelList> {
  let cached: ListCache | undefined
  try {
    cached = e.chatgpt ? undefined : readJson<ListCache>(cacheFile(e))
    if (cached && cached.baseURL !== e.modelsURL) cached = undefined
  } catch {
    cached = undefined
  }
  const catalogP = loadCatalog(e.modelsDev, o.force)
  const manual = (cfg.manualModels[e.id] ?? []).map(id => ({ id }))
  const withManual = (raw: Raw[]) => [...raw, ...manual.filter(m => !raw.some(r => r.id === m.id))]
  if (cached && !o.force && Date.now() - cached.fetchedAt < TTL)
    return { models: describeModels(e, withManual(cached.raw), await catalogP, cfg), fetchedAt: cached.fetchedAt, origin: 'api' }
  try {
    const raw = await fetchModelList(e, o.signal)
    const fetchedAt = Date.now()
    if (!e.chatgpt) writeJson(cacheFile(e), { fetchedAt, baseURL: e.modelsURL, raw } satisfies ListCache)
    return { models: describeModels(e, withManual(raw), await catalogP, cfg), fetchedAt, origin: 'api' }
  } catch (err) {
    const error = classifyError(err)
    if (e.chatgpt || error.kind === 'aborted') throw error
    const catalog = await catalogP
    if (cached) return { models: describeModels(e, withManual(cached.raw), catalog, cfg), fetchedAt: cached.fetchedAt, stale: { error }, origin: 'api' }
    if (error.kind === 'not_found' || manual.length) {
      // No list endpoint: offer public metadata plus whatever the user typed.
      const raw = withManual(Object.entries(catalog).filter(([, m]) => m.status !== 'deprecated').map(([id, m]) => ({ id, name: m.name })))
      return { models: describeModels(e, raw, catalog, cfg), fetchedAt: Date.now(), origin: 'catalog', ...(error.kind === 'not_found' ? {} : { stale: { error } }) }
    }
    throw error
  }
}

export interface KeyCheck {
  ok: boolean
  /** The endpoint has no list API, so the key could not be checked. */
  unverified?: boolean
  error?: ProviderError
  list?: ModelList
}
/** Validates a key by listing models before anything is saved. */
export async function checkEndpoint(e: Endpoint, cfg: Config, signal?: AbortSignal): Promise<KeyCheck> {
  try {
    const raw = await fetchModelList(e, signal)
    const catalog = e.protocol === 'claude-agent' ? {} : await loadCatalog(e.modelsDev)
    return { ok: true, list: { models: describeModels(e, raw, catalog, cfg), fetchedAt: Date.now(), origin: 'api' } }
  } catch (err) {
    const error = classifyError(err)
    if (error.kind === 'not_found' && !e.modelsDocumented) return { ok: true, unverified: true }
    return { ok: false, error }
  }
}
