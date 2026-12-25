const CASE: Record<string, string> = { gpt: 'GPT', glm: 'GLM', deepseek: 'DeepSeek', minimax: 'MiniMax', qwq: 'QwQ', vl: 'VL', oss: 'OSS', ai: 'AI' }

/** Turns a raw model ID into a readable name. Display only: requests and logs keep the raw ID. */
export function formatModelName(id: string): string {
  let s = id.split('/').pop()!.replace(/:.*$/, '').replace(/@.*$/, '')
  s = s.replace(/-(\d{4}-\d{2}-\d{2}|20\d{6})$/, '').replace(/-latest$/, '')
  // Two adjacent 1-2 digit parts are a version number.
  s = s.replace(/(?<=^|[-_])(\d{1,2})-(\d{1,2})(?=$|[-_])/g, '$1.$2')
  const out = s
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(w => {
      const l = w.toLowerCase()
      if (CASE[l]) return CASE[l]
      if (/^o\d/.test(l)) return l
      if (/^\d+(\.\d+)?[bkm]$/.test(l)) return l.toUpperCase()
      if (/^[a-z]\d/.test(l)) return l.toUpperCase()
      const m = l.match(/^([a-z]{2,})(\d+(?:\.\d+)?)$/)
      if (m) return `${CASE[m[1]!] ?? m[1]![0]!.toUpperCase() + m[1]!.slice(1)} ${m[2]}`
      return /[A-Z]/.test(w) ? w : w[0]!.toUpperCase() + w.slice(1)
    })
  if (out[0] === 'GPT' && /^\d/.test(out[1] ?? '')) out.splice(0, 2, `GPT-${out[1]}`)
  return out.join(' ') || id
}

/** The part of an ID that formatModelName drops, used to tell duplicates apart. */
function droppedPart(id: string): string {
  const tag = /[:@](.+)$/.exec(id)?.[1]
  const base = id.replace(/[:@].*$/, '')
  const date = /-(\d{4}-\d{2}-\d{2}|20\d{6})$/.exec(base)?.[1]
  return [date, /-latest$/.test(base) ? 'latest' : undefined, tag].filter(Boolean).join(' ')
}

/** Display names for a list: alias, then the vendor's own name, then the formatted ID; duplicates get a suffix. */
export function displayNames(models: { id: string; name?: string | undefined }[], aliases: Record<string, string> = {}): Map<string, string> {
  const base = new Map(models.map(m => [m.id, aliases[m.id] ?? (m.name && m.name !== m.id ? m.name : formatModelName(m.id))]))
  const count = new Map<string, number>()
  for (const n of base.values()) count.set(n, (count.get(n) ?? 0) + 1)
  const out = new Map<string, string>()
  const used = new Set<string>()
  for (const [id, n] of base) {
    let name = n
    if (count.get(n)! > 1 && !aliases[id]) {
      const extra = droppedPart(id)
      if (extra) name = `${n} (${extra})`
      if (used.has(name)) name = `${n} (${id})`
    }
    used.add(name)
    out.set(id, name)
  }
  return out
}
