import { Attr, type CellBuffer, glyph } from './buffer.ts'
import { type ColorDepth, sgrColor } from './color.ts'

const RISKLESS = /^[\u2500-\u259f\u3000-\u30ff\u3400-\u9fff\uac00-\ud7a3\uff01-\uff60]$/
const steadyCache: boolean[] = []
/** True for characters whose width terminals agree on; after anything else the column is set explicitly. */
const steady = (id: number): boolean => id < 128 || (steadyCache[id] ??= RISKLESS.test(glyph(id)))

function sgr(fg: number, bg: number, attrs: number, depth: ColorDepth): string {
  const p = ['0']
  if (attrs & Attr.bold) p.push('1')
  if (attrs & Attr.dim) p.push('2')
  if (attrs & Attr.italic) p.push('3')
  if (attrs & Attr.underline) p.push('4')
  if (attrs & Attr.inverse) p.push('7')
  if (attrs & Attr.strike) p.push('9')
  if (depth !== 'none') {
    if (fg) p.push(sgrColor(fg, false, depth))
    if (bg) p.push(sgrColor(bg, true, depth))
  }
  return `\x1b[${p.join(';')}m`
}

/** Escape sequences that turn `prev` into `next`; empty when nothing changed. */
export function diffFrames(prev: CellBuffer | null, next: CellBuffer, depth: ColorDepth): string {
  const { width: W, height: H } = next
  const full = !prev || prev.width !== W || prev.height !== H
  let out = full ? '\x1b[0m\x1b[2J' : ''
  let cx = -1
  let cy = -1
  let style = ''
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x
      const w = next.wide[i]!
      if (w === 0) continue
      if (!full) {
        const p = prev!
        const same =
          p.ch[i] === next.ch[i] && p.wide[i] === w && p.fg[i] === next.fg[i] && p.bg[i] === next.bg[i] && p.attrs[i] === next.attrs[i] &&
          (w === 1 || (p.wide[i + 1] === 0 && p.bg[i + 1] === next.bg[i + 1]))
        if (same) continue
      } else if (next.ch[i] === 32 && !next.bg[i] && !next.attrs[i]) continue
      if (cy !== y) out += `\x1b[${y + 1};${x + 1}H`
      else if (cx !== x) out += `\x1b[${x + 1}G`
      const s = sgr(next.fg[i]!, next.bg[i]!, next.attrs[i]!, depth)
      if (s !== style) {
        out += s
        style = s
      }
      out += glyph(next.ch[i]!)
      cy = y
      // Writing the last column leaves the cursor in a terminal-specific state.
      cx = x + w >= W || !steady(next.ch[i]!) ? -1 : x + w
    }
  }
  return out && style ? `${out}\x1b[0m` : out
}
