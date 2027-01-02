import type { ModelOverride } from '../core/config.ts'

export interface EffortInfo {
  /** Weakest to strongest. */
  levels: string[]
  default?: string
  canDisable?: boolean
  source: 'api' | 'models.dev' | 'config' | 'default'
}

const ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const rank = (l: string): number => ORDER.indexOf(l)

/** Sorts known levels by strength. Unknown names stay next to their original neighbour. */
export function sortLevels(levels: string[]): string[] {
  const uniq = [...new Set(levels)]
  const known = uniq.filter(l => rank(l) >= 0)
  const descending = known.length > 1 && rank(known[0]!) > rank(known.at(-1)!)
  const list = descending ? uniq.reverse() : uniq
  const sorted = list.filter(l => rank(l) >= 0).sort((a, b) => rank(a) - rank(b))
  let k = 0
  return list.map(l => (rank(l) >= 0 ? sorted[k++]! : l))
}

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined)
const strings = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined)

function build(levels: string[], def: unknown, canDisable: boolean | undefined, source: EffortInfo['source']): EffortInfo | undefined {
  const off = levels.includes('none')
  const sorted = sortLevels(levels.filter(l => l !== 'none'))
  const disable = canDisable ?? (off || undefined)
  if (!sorted.length && !disable) return undefined
  return {
    levels: sorted,
    ...(typeof def === 'string' && sorted.includes(def) ? { default: def } : {}),
    ...(disable !== undefined ? { canDisable: disable } : {}),
    source,
  }
}

/** Reads effort levels from one entry of a vendor's model list, whatever shape it uses. */
export function effortFromApi(m: Obj): EffortInfo | undefined {
  const caps = obj(m.capabilities)
  const anth = obj(caps?.effort)
  if (anth) {
    const levels = Object.entries(anth).filter(([k, v]) => k !== 'supported' && obj(v)?.supported === true).map(([k]) => k)
    const disabled = obj(obj(obj(caps?.thinking)?.types)?.disabled)?.supported
    return anth.supported === false ? undefined : build(levels, undefined, typeof disabled === 'boolean' ? disabled : undefined, 'api')
  }
  if (Array.isArray(m.supported_reasoning_levels)) {
    const levels = strings(m.supported_reasoning_levels.map(l => obj(l)?.effort ?? l))
    if (levels?.length) return build(levels, m.default_reasoning_level, undefined, 'api')
  }
  const eff = obj(m.effort)
  if (eff) return build(strings(eff.supported_levels) ?? [], eff.default_level, undefined, 'api')
  const r = obj(m.reasoning)
  if (r && ('supported_efforts' in r || 'mandatory' in r)) {
    const levels = strings(r.supported_efforts)
    // null means the vendor did not declare levels one by one; let the next source answer.
    if (!levels) return undefined
    return build(levels, r.default_effort, r.mandatory === true ? false : true, 'api')
  }
  return undefined
}

/** models.dev lists options such as {type:"effort",values:[...]}, {type:"toggle"}, {type:"budget_tokens"}. */
export function effortFromModelsDev(m: Obj): EffortInfo | undefined {
  const opts = Array.isArray(m.reasoning_options) ? m.reasoning_options.map(obj) : []
  const eff = opts.find(o => o?.type === 'effort')
  const toggle = opts.some(o => o?.type === 'toggle')
  return build(strings(eff?.values) ?? [], eff?.default, toggle || undefined, 'models.dev')
}

export function resolveEffort(api: EffortInfo | undefined, dev: EffortInfo | undefined, user: ModelOverride['effort'], defaultOn = true): EffortInfo | undefined {
  // A vendor entry with no levels (only a toggle, say) declares nothing usable.
  if (api?.levels.length) return api
  if (dev?.levels.length) return dev
  if (user) return build(user.levels, user.default, user.canDisable, 'config')!
  // Unknown model: offer the standard ladder (Anthropic output_config.effort
  // and OpenAI reasoning.effort share low/medium/high/xhigh/max).
  return defaultOn ? { levels: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium', source: 'default' } : undefined
}

/** Best level for a model that lacks the wanted one: the strongest that is not stronger. */
export function lowerTo(info: EffortInfo | undefined, wanted: string): string | undefined {
  if (!info?.levels.length) return undefined
  if (info.levels.includes(wanted)) return wanted
  if (rank(wanted) < 0) return info.default
  const known = info.levels.filter(l => rank(l) >= 0 && rank(l) <= rank(wanted))
  if (known.length) return known.at(-1)
  return info.levels.find(l => rank(l) >= 0) ?? info.default
}

/** Real effort sent while supercode is on; undefined means "send no parameter". */
export function supercodeEffort(info: EffortInfo | undefined): string | undefined {
  if (!info?.levels.length) return undefined
  if (info.levels.includes('xhigh')) return 'xhigh'
  const known = info.levels.filter(l => rank(l) >= 0 && rank(l) <= rank('xhigh'))
  return known.at(-1) ?? info.default
}
