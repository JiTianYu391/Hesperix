import type { HLJSApi } from 'highlight.js'
import path from 'node:path'
import type { Theme } from './theme.ts'
import type { Line, Span } from './spans.ts'

let hljs: HLJSApi | null = null
let loading: Promise<void> | null = null
/** Loading takes tens of milliseconds, so it happens after the first frame; until then code is plain. */
export function loadHighlighter(): Promise<void> {
  return (loading ??= import('highlight.js/lib/common').then(m => {
    hljs = m.default
  }))
}
export const highlighterReady = (): boolean => hljs !== null

type Kind = keyof Theme['syntax']
const CLASS: Record<string, Kind> = {
  keyword: 'keyword', built_in: 'type', literal: 'number', number: 'number', operator: 'punctuation', punctuation: 'punctuation', string: 'string', regexp: 'string', subst: 'variable', symbol: 'number', char: 'string',
  comment: 'comment', doctag: 'comment', quote: 'comment', meta: 'comment', title: 'function', function: 'function', type: 'type', class: 'type', params: 'variable', variable: 'variable', attr: 'function', attribute: 'function', property: 'function',
  name: 'keyword', tag: 'punctuation', 'selector-tag': 'keyword', 'selector-class': 'type', 'selector-id': 'type', section: 'function', bullet: 'number', link: 'string', 'template-variable': 'variable', 'template-tag': 'keyword',
}
const ENT: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#x27;': "'" }
const EXT: Record<string, string> = { mts: 'ts', cts: 'ts', mjs: 'js', cjs: 'js', htm: 'html', vue: 'html', svelte: 'html', h: 'c', hpp: 'cpp', yml: 'yaml', zsh: 'bash', dockerfile: 'bash', jsonc: 'json', toml: 'ini' }

export function languageOf(file: string): string {
  const ext = (path.extname(file).slice(1) || path.basename(file)).toLowerCase()
  return EXT[ext] ?? ext
}

const cache = new Map<string, Line[]>()
/** Coloured lines, or plain ones when the language is unknown. */
export function highlight(code: string, lang: string, theme: Theme): Line[] {
  const plain = (): Line[] => code.split('\n').map(t => [{ text: t, style: { fg: theme.text } }])
  if (!hljs || !lang || !hljs.getLanguage(lang) || code.length > 60_000) return plain()
  const key = `${theme.name}\0${lang}\0${code}`
  const hit = cache.get(key)
  if (hit) return hit
  const html = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
  const lines: Line[] = [[]]
  const stack: (Kind | undefined)[] = []
  for (const m of html.matchAll(/<span class="([^"]*)">|<\/span>|[^<]+/g)) {
    if (m[1] !== undefined) {
      const c = m[1].split(' ')[0]!.replace(/^hljs-/, '')
      stack.push(CLASS[c] ?? stack.at(-1))
    } else if (m[0] === '</span>') stack.pop()
    else {
      const kind = stack.at(-1)
      const style = { fg: kind ? theme.syntax[kind] : theme.text }
      m[0].replace(/&(?:amp|lt|gt|quot|#x27);/g, e => ENT[e]!).split('\n').forEach((t, i) => {
        if (i) lines.push([])
        if (t) lines.at(-1)!.push({ text: t, style } satisfies Span)
      })
    }
  }
  if (cache.size > 400) cache.clear()
  cache.set(key, lines)
  return lines
}
