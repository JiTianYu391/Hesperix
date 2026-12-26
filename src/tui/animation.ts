import { Attr, type CellBuffer, glyph } from './buffer.ts'
import { type Color, type ColorDepth, DEFAULT, gradient, mix, readable } from './color.ts'
import type { Line } from './spans.ts'
import type { Theme } from './theme.ts'
import { graphemes, graphemeWidth } from './width.ts'

export const RIPPLE_MS = 900
export const FADE_MS = 250
export const easeOut = (t: number): number => 1 - (1 - t) ** 3
export const clamp01 = (t: number): number => (t < 0 ? 0 : t > 1 ? 1 : t)

/** Deterministic per-cell noise so a frame depends only on its inputs. */
const noise = (x: number, y: number, k: number): number => {
  const n = Math.sin(x * 127.1 + y * 311.7 + k * 74.7) * 43758.5453
  return n - Math.floor(n)
}

export const rippleDistance = (x: number, y: number, o: { x: number; y: number }): number => Math.hypot((x - o.x) * 0.5, y - o.y)

function maxRadius(w: number, h: number, o: { x: number; y: number }): number {
  return Math.max(...[[0, 0], [w, 0], [0, h], [w, h]].map(([x, y]) => rippleDistance(x!, y!, o)))
}
export const rippleRadius = (elapsed: number, w: number, h: number, o: { x: number; y: number }): number =>
  easeOut(clamp01(elapsed / RIPPLE_MS)) * (maxRadius(w, h, o) + 5)

/** Lines, blocks and shapes such as the slider's dots are drawing, not text. */
const isText = (g: string): boolean => {
  const c = g.codePointAt(0)!
  return c > 32 && !(c >= 0x2500 && c <= 0x25ff)
}

/**
 * Expanding purple wave drawn over a finished frame. Text is kept and stays at
 * 4.5:1 or better on the mixed background; noise only lands well away from it.
 * The frame underneath is never changed, so colours return with the next one.
 */
export function ripple(buf: CellBuffer, elapsed: number, origin: { x: number; y: number }, theme: Theme, depth: ColorDepth = 'truecolor'): CellBuffer {
  const p = elapsed / RIPPLE_MS
  if (p < 0 || p >= 1) return buf
  const radius = rippleRadius(elapsed, buf.width, buf.height, origin)
  const front = 3
  const trail = 9
  const fade = 1 - clamp01((p - 0.75) / 0.25)
  for (let y = 0; y < buf.height; y++)
    for (let x = 0; x < buf.width; x++) {
      const behind = radius - rippleDistance(x, y, origin)
      if (behind < -front || behind > trail) continue
      const k = (behind < 0 ? 1 + behind / front : 1 - behind / trail) * fade
      if (k <= 0.02) continue
      const n = noise(x, y, Math.floor(elapsed / 66))
      const color = gradient(theme.ripple, clamp01(k * 1.1 - 0.1))
      buf.tint(x, y, bg => ({ bg: mix(bg === DEFAULT ? theme.background : bg, color, k * (0.45 + 0.2 * n)) }))
      const i = y * buf.width + x
      const g = glyph(buf.ch[i]!)
      if (isText(g)) {
        const fg = buf.fg[i]!
        buf.fg[i] = readable(fg === DEFAULT ? theme.text : fg, buf.bg[i]!, 4.5, depth)
        buf.attrs[i]! &= ~Attr.dim
      } else if (behind > -front && behind < front && n < 0.3 * k && buf.isBlank(x, y) && [i - 1, i + 1].every(j => buf.wide[j] !== 0 && !isText(glyph(buf.ch[j] ?? 32)))) {
        buf.setCell(x, y, n < 0.08 ? '▓' : n < 0.17 ? '▒' : '░', 1, { fg: color, bg: buf.bg[i]! })
      }
    }
  return buf
}

/** A light band about three characters wide sweeping left to right. */
export function shimmer(text: string, now: number, base: Color, glow: Color, periodMs: number, attrs = 0): Line {
  const gs = graphemes(text)
  const total = gs.reduce((n, g) => n + graphemeWidth(g), 0)
  const span = total + 12
  const head = ((now % periodMs) / periodMs) * span - 4
  let x = 0
  return gs.map(g => {
    const d = Math.abs(x + graphemeWidth(g) / 2 - head)
    x += graphemeWidth(g)
    return { text: g, style: { fg: mix(base, glow, clamp01(1 - d / 2.2)), attrs } }
  })
}

/** Gradient that drifts through the characters. */
export function flowingGradient(text: string, now: number, stops: Color[], periodMs = 3200, attrs = 0): Line {
  const gs = graphemes(text)
  const loop = [...stops, ...stops.slice(0, -1).reverse()]
  return gs.map((g, i) => ({ text: g, style: { fg: gradient(loop, (((i / Math.max(8, gs.length)) * 0.5 - now / periodMs) % 1 + 1) % 1), attrs } }))
}
