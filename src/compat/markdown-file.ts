import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

export interface MarkdownFile {
  data: Record<string, unknown>
  body: string
  /** Something was off but could be read. */
  warning?: string
}

const plainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Splits YAML frontmatter from the body. Throws when the frontmatter cannot be read at all. */
export function parseMarkdown(text: string): MarkdownFile {
  const src = text.replace(/^\ufeff/, '').replace(/\r\n/g, '\n')
  const m = /^---[ \t]*\n([\s\S]*?)(?:\n---[ \t]*(?:\n|$)|^---[ \t]*(?:\n|$))/m.exec(src)
  if (!m || m.index !== 0) return { data: {}, body: src.trim() }
  const body = src.slice(m[0].length).trim()
  const read = (y: string): Record<string, unknown> => {
    const v = parse(y, { logLevel: 'silent', prettyErrors: false }) as unknown
    if (v === null || v === undefined) return {}
    if (!plainObject(v)) throw new Error('the frontmatter is not a list of "key: value" lines')
    return v
  }
  try {
    return { data: read(m[1]!), body }
  } catch (e) {
    // Files written for other programs often hold unquoted values with colons or leading special characters.
    const quoted = m[1]!.replace(/^([\w-]+):[ \t]+(?!["'|>])(.+)$/gm, (_, k: string, v: string) => `${k}: ${JSON.stringify(v.trim())}`)
    try {
      return { data: read(quoted), body, warning: 'the YAML is not valid; values were read as plain text' }
    } catch {
      throw new Error(`invalid frontmatter: ${(e as Error).message.split('\n')[0]}`)
    }
  }
}
export const readMarkdown = (file: string): MarkdownFile => parseMarkdown(readFileSync(file, 'utf8'))

export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v.trim() || undefined : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined)
/** Lists come as YAML sequences or as one string; `Bash(a b)` counts as one entry. */
export function list(v: unknown): string[] | undefined {
  if (Array.isArray(v)) return v.map(str).filter((s): s is string => !!s)
  const s = str(v)
  if (s === undefined) return undefined
  return s.match(/[^\s,(]+(?:\([^)]*\))?/g) ?? []
}
