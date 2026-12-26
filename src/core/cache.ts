import { createHash } from 'node:crypto'
import type { Price } from '../providers/models.ts'
import type { ChatRequest } from '../providers/client.ts'
import { L } from './i18n.ts'
import type { Message, ToolResultBlock, Usage } from './types.ts'

// --- Money ----------------------------------------------------------------

/** Rates in USD per million tokens that apply to a prompt of this size. */
export function ratesFor(p: Price, input: number): { input: number; output: number; read: number; write: number } {
  const t = p.tiers?.filter(x => input > x.over).sort((a, b) => b.over - a.over)[0] ?? p
  // Without a published rate a cached token counts like any other.
  return { input: t.input, output: t.output, read: t.cacheRead ?? t.input, write: t.cacheWrite ?? t.input }
}
export function costOf(p: Price | undefined, u: Usage): number | undefined {
  if (!p) return undefined
  const r = ratesFor(p, u.input)
  const read = u.cacheRead ?? 0
  const write = u.cacheWrite ?? 0
  return (Math.max(0, u.input - read - write) * r.input + read * r.read + write * r.write + u.output * r.output) / 1e6
}
export const money = (usd: number): string => (usd >= 0.995 ? `$${usd.toFixed(2)}` : usd >= 0.01 ? `$${usd.toFixed(3)}` : usd > 0 ? `$${usd.toFixed(4)}` : '$0')
export const hitRate = (u: Usage): number | undefined => (u.cacheRead === undefined || !u.input ? undefined : u.cacheRead / u.input)

export interface LedgerRow {
  provider: string
  model: string
  requests: number
  usage: Usage
  /** Missing when the vendor's price is not known. */
  cost?: number
}
const plus = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0))
export const sum = (a: Usage, b: Usage): Usage => {
  const cacheRead = plus(a.cacheRead, b.cacheRead)
  const cacheWrite = plus(a.cacheWrite, b.cacheWrite)
  return { input: a.input + b.input, output: a.output + b.output, ...(cacheRead === undefined ? {} : { cacheRead }), ...(cacheWrite === undefined ? {} : { cacheWrite }) }
}

/** What was spent since the program started, by model, sub-agents included. */
export class Ledger {
  readonly rows = new Map<string, LedgerRow>()
  add(provider: string, model: string, price: Price | undefined, u: Usage): void {
    const key = `${provider}/${model}`
    const r = this.rows.get(key) ?? { provider, model, requests: 0, usage: { input: 0, output: 0 } }
    const cost = plus(r.cost, costOf(price, u))
    this.rows.set(key, { ...r, requests: r.requests + 1, usage: sum(r.usage, u), ...(cost === undefined ? {} : { cost }) })
  }
}

// --- What changed between two requests --------------------------------------

export const sha = (s: string): string => createHash('sha256').update(s).digest('base64url').slice(0, 16)
const known = new WeakMap<Message, string>()
const messageHash = (m: Message): string => {
  let h = known.get(m)
  // Labels and displays are for the screen; the vendor never sees them.
  if (!h) known.set(m, (h = sha(JSON.stringify([m.role, m.role === 'assistant' ? m.raw : 0, m.blocks.map(b => (b.type === 'tool_result' ? { ...b, display: 0 } : b))]))))
  return h
}
interface Print {
  model: string
  effort: string
  tools: string[]
  system: string
  messages: string[]
}
export const printOf = (r: Pick<ChatRequest, 'endpoint' | 'model' | 'effort' | 'tools' | 'system' | 'messages'>): Print => ({
  model: `${r.endpoint.id}/${r.model.id}`, effort: r.effort ?? '', tools: r.tools.map(t => sha(JSON.stringify(t))), system: sha(r.system), messages: r.messages.map(messageHash),
})
export type Cause = 'model' | 'effort' | 'tools' | 'system' | 'history' | 'idle' | 'vendor'

/** The first thing, in the order vendors build a prompt, that keeps the older request from being a prefix of the newer one. */
export function changed(a: Print, b: Print): { cause: Cause; at?: number } | undefined {
  if (a.model !== b.model) return { cause: 'model' }
  if (a.tools.join() !== b.tools.join()) return { cause: 'tools' }
  if (a.system !== b.system) return { cause: 'system' }
  const at = a.messages.findIndex((h, i) => b.messages[i] !== h)
  if (at >= 0) return { cause: 'history', at }
  if (a.effort !== b.effort) return { cause: 'effort' }
  return undefined
}

export interface Drop {
  cause: Cause
  /** Tokens that had to be paid in full again. */
  tokens: number
  from: number
  to: number
  text: string
}
const SMALL = 4000

/** Watches the vendor's cache figures of one conversation. */
export class CacheWatch {
  private last: { print: Print; usage: Usage; at: number } | undefined
  /** Newest first reason for a sudden drop, for /usage. */
  drop: Drop | undefined
  /** Usage of the newest request. */
  newest: Usage | undefined
  total: Usage = { input: 0, output: 0 }
  requests = 0
  private readonly said = new Set<Cause>()

  get lastAt(): number | undefined {
    return this.last?.at
  }
  /** The next request starts over on purpose, e.g. after compaction. */
  expectMiss(): void {
    this.last = undefined
  }
  reset(): void {
    this.last = this.newest = this.drop = undefined
    this.total = { input: 0, output: 0 }
    this.requests = 0
    this.said.clear()
  }

  /** Returns a drop the user has not been told about yet. */
  record(print: Print, usage: Usage, minutes: number, now = Date.now()): Drop | undefined {
    const prev = this.last
    this.last = { print, usage, at: now }
    this.newest = usage
    this.total = sum(this.total, usage)
    this.requests++
    if (!prev || usage.cacheRead === undefined) return undefined
    const could = prev.usage.input
    const before = hitRate(prev.usage) ?? 0
    const share = Math.min(1, usage.cacheRead / Math.max(1, could))
    // Something large was cached a moment ago, and now most of it is not.
    if (could < SMALL || before < 0.5 || share >= 0.5) return undefined
    const diff = changed(prev.print, print)
    const idle = Math.round((now - prev.at) / 60_000)
    const cause = diff?.cause ?? (now - prev.at > minutes * 60_000 ? 'idle' : 'vendor')
    const why: Record<Cause, string> = {
      model: L('换了模型', 'the model changed'),
      effort: L('思考强度变了', 'the effort level changed'),
      tools: L('工具定义变了', 'the tool definitions changed'),
      system: L('系统提示变了', 'the system prompt changed'),
      history: L(`历史消息从第 ${(diff?.at ?? 0) + 1} 条起变了`, `the history changed from message ${(diff?.at ?? 0) + 1} on`),
      idle: L(`间隔 ${idle} 分钟，缓存已过期`, `the cache expired after ${idle} minutes`),
      vendor: L('发送的前缀没有变，是厂商那边没有命中', 'the prefix is unchanged; the vendor did not find it in its cache'),
    }
    const tokens = Math.max(0, could - usage.cacheRead)
    const to = hitRate(usage) ?? 0
    this.drop = { cause, tokens, from: before, to, text: L(`缓存命中率从 ${Math.round(before * 100)}% 降到 ${Math.round(to * 100)}%：${why[cause]}`, `The cache hit rate fell from ${Math.round(before * 100)}% to ${Math.round(to * 100)}%: ${why[cause]}`) }
    if (this.said.has(cause)) return undefined
    this.said.add(cause)
    return this.drop
  }
}

// --- First one alone --------------------------------------------------------

/**
 * Lets the first of several requests with the same beginning go ahead. A cache
 * entry can be read only once the first answer has started, so the others wait
 * for that, or for a few seconds at most.
 */
export class PrefixGate {
  private readonly ways = new Map<string, { at: number; open: Promise<void> | undefined }>()
  private readonly waitMs: number
  constructor(waitMs = 5000) {
    this.waitMs = waitMs
  }
  /** Resolves when the caller may send; `started` tells the others. */
  async enter(key: string, minutes: number, signal: AbortSignal): Promise<() => void> {
    const w = this.ways.get(key)
    if (w?.open) {
      await Promise.race([w.open, new Promise<void>(r => signal.addEventListener('abort', () => r(), { once: true }))])
      return () => {}
    }
    if (w && Date.now() - w.at < minutes * 60_000) {
      w.at = Date.now()
      return () => {}
    }
    let open = () => {}
    const entry = { at: Date.now(), open: undefined as Promise<void> | undefined }
    entry.open = new Promise<void>(r => (open = r))
    this.ways.set(key, entry)
    const done = () => {
      clearTimeout(timer)
      entry.open = undefined
      open()
    }
    const timer = setTimeout(done, this.waitMs)
    return done
  }
}

// --- Taking old results out ---------------------------------------------------

const RESULT = 2000
const KEEP_RECENT = 40_000
const tokens = (chars: number): number => Math.ceil(chars / 3.5)
const chars = (m: Message): number => m.blocks.reduce((n, b) => n + (b.type === 'text' || b.type === 'thinking' || b.type === 'tool_result' ? b.text.length : b.type === 'image' ? 6000 : JSON.stringify(b.input).length), 0)
export const REMOVED = '[This older result was removed to save context.'

export interface PrunePlan {
  /** IDs of the tool results to take out. */
  ids: string[]
  removed: number
  /** Expected saving in USD. */
  gain: number
}
/**
 * Decides whether removing old tool results pays off. Everything after the first
 * removal has to be computed again, so:
 *   price of it = tokens after it × (rate without cache − rate with cache)
 *   gain        = removed tokens × rate with cache × expected further requests
 * Without a price nothing is removed. When the cache has expired anyway, the
 * first request is paid in full either way.
 */
export function planPrune(messages: Message[], o: { price: Price | undefined; further: number; cold: boolean; minimum?: number }): PrunePlan | undefined {
  if (!o.price) return undefined
  const size = messages.map(m => tokens(chars(m)))
  const total = size.reduce((a, b) => a + b, 0)
  const r = ratesFor(o.price, total)
  if (!(r.input > 0)) return undefined
  // The newest results are what the model is working with.
  let edge = messages.length
  for (let left = KEEP_RECENT; edge > 0 && left > 0; edge--) left -= chars(messages[edge - 1]!)
  const found: { at: number; r: ToolResultBlock; saves: number }[] = []
  for (let i = 0; i < edge; i++)
    for (const b of messages[i]!.blocks) if (b.type === 'tool_result' && b.text.length > RESULT && !b.text.startsWith(REMOVED)) found.push({ at: i, r: b, saves: tokens(b.text.length - 150) })
  // Signed thinking is bound to everything before it; the vendor rejects it after a change.
  const signed = messages.findLastIndex(m => m.role === 'assistant' && isSigned(m.raw?.content))
  let best: PrunePlan | undefined
  let removed = 0
  for (let k = found.length - 1; k >= 0; k--) {
    const f = found[k]!
    if (f.at < signed) break
    removed += f.saves
    const after = size.slice(f.at).reduce((a, b) => a + b, 0) - removed
    const again = o.cold ? 0 : Math.max(0, after) * (Math.max(r.input, r.write) - r.read)
    const gain = (removed * (o.cold ? Math.max(r.input, r.write) + r.read * Math.max(0, o.further - 1) : r.read * o.further) - again) / 1e6
    if (removed >= (o.minimum ?? 5000) && gain > (best?.gain ?? 0)) best = { ids: found.slice(k).map(x => x.r.id), removed, gain }
  }
  return best
}
function isSigned(raw: unknown): boolean {
  if (Array.isArray(raw)) return raw.some(b => b?.type === 'thinking' || b?.type === 'redacted_thinking')
  const d = (raw as { details?: unknown[] } | undefined)?.details
  return Array.isArray(d) && d.length > 0
}
