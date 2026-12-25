import { eastAsianWidth } from 'get-east-asian-width'

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const ZERO = /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Mark}\p{Surrogate}]+$/u
const EMOJI = /\p{RGI_Emoji}/v
const cache = new Map<string, number>()

/** Display width (0, 1 or 2 cells) of one grapheme cluster. */
export function graphemeWidth(g: string): number {
  const c = g.charCodeAt(0)
  if (g.length === 1 && c < 0x7f) return c < 0x20 ? 0 : 1
  let w = cache.get(g)
  if (w === undefined) {
    if (ZERO.test(g)) w = 0
    else if (EMOJI.test(g)) w = 2
    else w = eastAsianWidth(g.codePointAt(0)!) === 2 ? 2 : 1
    if (cache.size > 20_000) cache.clear()
    cache.set(g, w)
  }
  return w
}

const ASCII = /^[\x20-\x7e]*$/

/** Splits into grapheme clusters; ASCII takes a fast path. */
export function graphemes(s: string): string[] {
  if (ASCII.test(s)) return s.split('')
  const out: string[] = []
  for (const { segment } of segmenter.segment(s)) out.push(segment)
  return out
}

export function stringWidth(s: string): number {
  if (ASCII.test(s)) return s.length
  let w = 0
  for (const g of graphemes(s)) w += graphemeWidth(g)
  return w
}

/** Cuts to at most `max` cells without splitting a wide character. */
export function truncate(s: string, max: number, ellipsis = '…'): string {
  if (max <= 0) return ''
  if (stringWidth(s) <= max) return s
  const room = max - stringWidth(ellipsis)
  let w = 0
  let out = ''
  for (const g of graphemes(s)) {
    const gw = graphemeWidth(g)
    if (w + gw > room) break
    out += g
    w += gw
  }
  return room < 0 ? '' : out + ellipsis
}

export function padEnd(s: string, width: number): string {
  return s + ' '.repeat(Math.max(0, width - stringWidth(s)))
}

/** Strips escape sequences and control characters so untrusted text cannot drive the terminal. */
export function sanitize(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[P^_X][\s\S]*?(?:\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]?/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
}
