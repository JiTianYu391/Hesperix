import { clamp01 } from '../animation.ts'
import { Attr } from '../buffer.ts'
import { mix } from '../color.ts'
import type { PaintContext } from '../node.ts'

interface Letter {
  glyph: number
  row: number
  start: number
}

/** Track just the visible glyphs. Wrapping and Markdown delimiters don't count as new letters. */
export class StreamFade {
  private previous: Letter[] = []
  private layout?: string
  private length = 0

  paint(ctx: PaintContext, top: number, bottom: number, length: number, mode: 'text' | 'expanded' | 'collapsed'): boolean {
    const { rect, clip, buf, now, theme } = ctx
    const first = Math.max(top, rect.y, clip.y, 0)
    const last = Math.min(bottom, rect.y + rect.h, clip.y + clip.h, buf.height)
    const cells: number[] = []
    for (let y = first; y < last; y++) {
      const end = Math.min(rect.x + rect.w, clip.x + clip.w, buf.width)
      for (let x = Math.max(0, rect.x, clip.x); x < end; x++) {
        const i = y * buf.width + x
        if (!buf.wide[i] || buf.ch[i] === 32) continue
        // The thinking header and its clock are upright, only the preview is italic.
        if (mode !== 'text' && y === top && !(buf.attrs[i]! & Attr.italic)) continue
        cells.push(i)
      }
    }

    const layout = mode + rect.w
    const growing = length > this.length && (!this.layout || this.layout === layout)
    const old = this.previous
    // As the transcript scrolls, discard rows that moved above the viewport.
    let offset = 0
    while (offset < old.length && old[offset]!.row < first - top) offset++
    let shared = 0
    if (mode === 'collapsed') {
      // The single-line preview rolls left as the current sentence grows.
      for (let n = Math.min(old.length, cells.length); n > 0; n--) {
        let j = 0
        while (j < n && old[old.length - n + j]!.glyph === buf.ch[cells[j]!]) j++
        if (j === n) {
          offset = old.length - n
          shared = n
          break
        }
      }
    } else {
      while (shared + offset < old.length && shared < cells.length && old[shared + offset]!.glyph === buf.ch[cells[shared]!]) shared++
    }
    // Share one stagger across network chunks. Only compress letters that
    // haven't started yet, so fast streams never queue more than 120 ms.
    let pending = shared
    if (growing && cells.length > shared) {
      while (pending > 0 && old[offset + pending - 1]!.start > now) pending--
    }
    const lastStart = pending ? old[offset + pending - 1]!.start : -Infinity
    const firstStart = Math.max(now, lastStart + 18)
    const step = Math.min(18, (now + 120 - firstStart) / Math.max(1, cells.length - pending - 1))
    const duration = mode === 'text' ? 320 : 380
    let active = false
    this.previous = cells.map((i, n) => {
      let start = this.layout === layout && n < shared ? old[offset + n]!.start : -Infinity
      if (growing && n >= pending) {
        const scheduled = firstStart + (n - pending) * step
        start = n < shared ? Math.min(start, scheduled) : scheduled
      }
      const p = clamp01((now - start) / duration)
      if (p < 1) {
        active = true
        const fg = mix(buf.bg[i] || theme.background, buf.fg[i] || theme.text, 0.2 + 0.8 * p * (1 + p - p * p))
        buf.fg[i] = fg
        if (buf.wide[i] === 2) buf.fg[i + 1] = fg
      }
      return { glyph: buf.ch[i]!, row: Math.floor(i / buf.width) - top, start }
    })
    this.layout = layout
    this.length = length
    if (active) ctx.animate()
    return active
  }
}
