const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»',
  bull: '•', middot: '·', times: '×', divide: '÷', deg: '°', plusmn: '±', larr: '←', rarr: '→', uarr: '↑', darr: '↓', harr: '↔', le: '≤', ge: '≥', ne: '≠', infin: '∞', euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶', zwj: '', zwnj: '', shy: '', check: '✓',
}
export const decodeEntities = (s: string): string =>
  s.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w{2,10}));/gi, (all, d, x, n) => {
    if (n) return NAMED[n] ?? NAMED[n.toLowerCase()] ?? all
    const code = d ? Number(d) : Number.parseInt(x, 16)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code < 0xe000) ? String.fromCodePoint(code) : ''
  })

const SKIP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'canvas', 'select', 'button', 'form', 'dialog', 'nav', 'footer', 'aside'])
const RAW = new Set(['script', 'style', 'textarea', 'title'])
const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'header', 'table', 'tr', 'ul', 'ol', 'dl', 'dt', 'dd', 'figure', 'figcaption', 'blockquote', 'details', 'summary', 'address', 'hr'])
const TAG = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[!?][^>]*>|<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g

const attr = (s: string, name: string): string | undefined => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(s)
  const v = m && (m[1] ?? m[2] ?? m[3])
  return v === undefined || v === null ? undefined : decodeEntities(v)
}

/** Turns a web page into compact Markdown: headings, links, lists, tables and code survive; chrome does not. */
export function htmlToMarkdown(html: string, base: string): { title: string; text: string } {
  const title = decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').replace(/\s+/g, ' ').trim()
  const main = /<(main|article)\b[^>]*>[\s\S]{500,}<\/\1>/i.exec(html)?.[0]
  const src = main ?? /<body\b[^>]*>([\s\S]*)/i.exec(html)?.[1] ?? html
  let out = ''
  let skip: { tag: string; depth: number } | null = null
  let pre = 0
  let li: { ordered: boolean; n: number }[] = []
  let href: { url: string; at: number } | null = null
  let cell = false
  const nl = (n: number) => {
    out = out.replace(/[ \t]+$/, '')
    const have = /\n*$/.exec(out)![0].length
    if (out && have < n) out += '\n'.repeat(n - have)
  }
  const text = (raw: string) => {
    if (skip || !raw) return
    const t = decodeEntities(raw)
    if (pre) out += t
    else {
      const c = t.replace(/\s+/g, ' ')
      out += /(^|[\s])$/.test(out) ? c.trimStart() : c
    }
  }
  let pos = 0
  TAG.lastIndex = 0
  for (let m = TAG.exec(src); m; m = TAG.exec(src)) {
    text(src.slice(pos, m.index))
    pos = TAG.lastIndex
    if (!m[2]) continue
    const close = m[1] === '/'
    const tag = m[2].toLowerCase()
    const attrs = m[3] ?? ''
    if (skip) {
      if (tag === skip.tag) skip.depth += close ? -1 : /\/\s*$/.test(attrs) ? 0 : 1
      if (skip.depth === 0) skip = null
      continue
    }
    if (!close && RAW.has(tag)) {
      const end = src.toLowerCase().indexOf(`</${tag}`, pos)
      if (end < 0) break
      pos = TAG.lastIndex = src.indexOf('>', end) + 1 || src.length
      continue
    }
    if (!close && SKIP.has(tag)) {
      if (!/\/\s*$/.test(attrs)) skip = { tag, depth: 1 }
      continue
    }
    const h = /^h([1-6])$/.exec(tag)
    if (h) {
      nl(2)
      if (!close) out += `${'#'.repeat(Number(h[1]))} `
    } else if (tag === 'br') out += '\n'
    else if (tag === 'pre') {
      nl(close ? 1 : 2)
      if (close) {
        pre = Math.max(0, pre - 1)
        out += '```\n\n'
      } else {
        pre++
        out += '```\n'
      }
    } else if (tag === 'code' && !pre) out += '`'
    else if (tag === 'ul' || tag === 'ol') {
      if (close) li.pop()
      else li.push({ ordered: tag === 'ol', n: 0 })
      nl(li.length ? 1 : 2)
    } else if (tag === 'li') {
      nl(1)
      const l = li.at(-1)
      if (!close) out += `${'  '.repeat(Math.max(0, li.length - 1))}${l?.ordered ? `${++l.n}.` : '-'} `
    } else if (tag === 'td' || tag === 'th') {
      if (!close) {
        out += cell ? ' | ' : '| '
        cell = true
      }
    } else if (tag === 'tr') {
      if (close && cell) out += ' |'
      cell = false
      nl(1)
    } else if (tag === 'a') {
      if (!close) {
        const u = attr(attrs, 'href')
        href = u && !/^(#|javascript:|data:)/i.test(u) ? { url: u, at: out.length } : null
      } else if (href) {
        const label = out.slice(href.at).trim()
        let url = href.url
        try {
          url = new URL(url, base).href
        } catch {
          // Keep it as written.
        }
        if (label && !label.includes('\n') && label !== url) out = `${out.slice(0, href.at)}[${label}](${url})`
        href = null
      }
    } else if (tag === 'img') {
      const alt = attr(attrs, 'alt')
      if (alt) out += `[image: ${alt}]`
    } else if (BLOCK.has(tag)) nl(tag === 'div' || tag === 'dt' || tag === 'dd' ? 1 : 2)
  }
  text(src.slice(pos))
  return { title, text: out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/^\s*[-*]\s*$/gm, '').trim() }
}
