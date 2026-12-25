import Yoga, { Align, Edge, FlexDirection, Gutter, Justify, MeasureMode, type Node as YogaNode, Overflow, PositionType, Display } from 'yoga-layout'
import type { CellBuffer, Rect } from './buffer.ts'
import type { MouseInput } from './input.ts'
import { type Line, lineWidth, paintLine, type Span, truncateLine, wrapLine } from './spans.ts'
import type { Color } from './color.ts'
import type { Theme } from './theme.ts'

export interface PaintContext {
  buf: CellBuffer
  rect: Rect
  clip: Rect
  theme: Theme
  /** Milliseconds from a monotonic clock. */
  now: number
  /** Asks for another frame after `ms`; without calls the screen stays idle. */
  animate(ms?: number): void
  setCursor(x: number, y: number): void
  /** Declares text that can be selected with the mouse and scrolled under the selection. */
  selectable(region: SelectableRegion): void
}

export interface SelectableRegion {
  id: string
  rect: Rect
  /** Content row shown at the top of `rect`. */
  scroll: number
  /** Text cells of a content row, or null past the end. */
  row(contentRow: number): Line | null
  scrollBy?(delta: number): void
}

export interface NodeMouseEvent {
  input: MouseInput
  /** Position relative to the node. */
  x: number
  y: number
  rect: Rect
  clicks: number
  stop(): void
}
export type MouseHandler = (e: NodeMouseEvent) => void

type Size = number | `${number}%` | 'auto'
export interface LayoutProps {
  direction?: 'row' | 'column'
  grow?: number
  shrink?: number
  basis?: Size
  width?: Size
  height?: Size
  minWidth?: number
  minHeight?: number
  maxWidth?: Size
  maxHeight?: Size
  padding?: number
  paddingX?: number
  paddingY?: number
  margin?: number
  marginTop?: number
  marginBottom?: number
  marginLeft?: number
  marginRight?: number
  gap?: number
  align?: 'start' | 'center' | 'end' | 'stretch'
  justify?: 'start' | 'center' | 'end' | 'between'
  position?: 'absolute' | 'relative'
  top?: Size
  left?: Size
  right?: Size
  bottom?: Size
  hidden?: boolean
}
export interface MouseProps {
  onMouseDown?: MouseHandler
  onClick?: MouseHandler
  /** Receives drag and the final release after a press on this node. */
  onDrag?: MouseHandler
  onDragEnd?: MouseHandler
  onWheel?: MouseHandler
  onMove?: MouseHandler
  onHover?: (inside: boolean) => void
}
export interface BoxProps extends LayoutProps, MouseProps {
  bg?: Color
  border?: Color
  /** Painted over the frame after children, e.g. for border highlights. */
  overlay?: (ctx: PaintContext) => void
  title?: Line
  titleRight?: Line
}
export interface TextProps extends LayoutProps, MouseProps {
  spans: Line | string | Span
  wrap?: 'wrap' | 'truncate'
}
export interface CanvasProps extends LayoutProps, MouseProps {
  paint: (ctx: PaintContext) => void
  measure?: (width: number) => number
}

export type HostType = 'h-box' | 'h-text' | 'h-canvas'
export const Box = 'h-box' as const
export const Text = 'h-text' as const
export const Canvas = 'h-canvas' as const
type AnyProps = BoxProps & Partial<TextProps> & Partial<CanvasProps>

const ALIGN = { start: Align.FlexStart, center: Align.Center, end: Align.FlexEnd, stretch: Align.Stretch }
const JUSTIFY = { start: Justify.FlexStart, center: Justify.Center, end: Justify.FlexEnd, between: Justify.SpaceBetween }

const inset = (v: Size | undefined) => (v === 'auto' ? undefined : v)
const toLine = (s: TextProps['spans']): Line => (typeof s === 'string' ? [{ text: s }] : Array.isArray(s) ? s : [s])

export class HostNode {
  readonly type: HostType
  props: AnyProps
  parent: HostNode | null = null
  readonly children: HostNode[] = []
  readonly yoga: YogaNode
  rect: Rect = { x: 0, y: 0, w: 0, h: 0 }
  clip: Rect = { x: 0, y: 0, w: 0, h: 0 }
  private freed = false

  constructor(type: HostType, props: object) {
    this.type = type
    this.props = props as AnyProps
    this.yoga = Yoga.Node.create()
    if (type === 'h-text')
      this.yoga.setMeasureFunc((w, wm) => {
        const line = toLine(this.props.spans ?? '')
        const width = wm === MeasureMode.Undefined ? Infinity : w
        const lines = this.layoutText(line, width)
        return { width: Math.min(width, Math.max(0, ...lines.map(lineWidth))), height: lines.length }
      })
    else if (type === 'h-canvas' && this.props.measure)
      this.yoga.setMeasureFunc((w, wm) => {
        const width = wm === MeasureMode.Undefined ? 80 : w
        return { width, height: this.props.measure!(width) }
      })
    this.apply()
  }

  private layoutText(line: Line, width: number): Line[] {
    if (this.props.wrap === 'truncate') return [truncateLine(line, width)]
    return wrapLine(line, Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1e9)
  }

  update(props: object): void {
    this.props = props as AnyProps
    this.apply()
    if (this.type === 'h-text' || (this.type === 'h-canvas' && this.props.measure)) this.yoga.markDirty()
  }

  private apply(): void {
    const p = this.props
    const y = this.yoga
    y.setFlexDirection(p.direction === 'row' ? FlexDirection.Row : FlexDirection.Column)
    y.setFlexGrow(p.grow ?? 0)
    y.setFlexShrink(p.shrink ?? 1)
    y.setFlexBasis(p.basis ?? 'auto')
    y.setWidth(p.width ?? 'auto')
    y.setHeight(p.height ?? 'auto')
    y.setMinWidth(p.minWidth)
    y.setMinHeight(p.minHeight)
    y.setMaxWidth(p.maxWidth === 'auto' ? undefined : p.maxWidth)
    y.setMaxHeight(p.maxHeight === 'auto' ? undefined : p.maxHeight)
    y.setPadding(Edge.All, p.padding ?? 0)
    y.setPadding(Edge.Horizontal, p.paddingX ?? p.padding ?? 0)
    y.setPadding(Edge.Vertical, p.paddingY ?? p.padding ?? 0)
    y.setMargin(Edge.All, p.margin ?? 0)
    y.setMargin(Edge.Top, p.marginTop ?? p.margin ?? 0)
    y.setMargin(Edge.Bottom, p.marginBottom ?? p.margin ?? 0)
    y.setMargin(Edge.Left, p.marginLeft ?? p.margin ?? 0)
    y.setMargin(Edge.Right, p.marginRight ?? p.margin ?? 0)
    y.setGap(Gutter.All, p.gap ?? 0)
    y.setBorder(Edge.All, p.border !== undefined ? 1 : 0)
    y.setAlignItems(ALIGN[p.align ?? 'stretch'])
    y.setJustifyContent(JUSTIFY[p.justify ?? 'start'])
    y.setPositionType(p.position === 'absolute' ? PositionType.Absolute : PositionType.Relative)
    y.setPosition(Edge.Top, inset(p.top))
    y.setPosition(Edge.Left, inset(p.left))
    y.setPosition(Edge.Right, inset(p.right))
    y.setPosition(Edge.Bottom, inset(p.bottom))
    y.setOverflow(Overflow.Hidden)
    y.setDisplay(p.hidden ? Display.None : Display.Flex)
  }

  insert(child: HostNode, before?: HostNode): void {
    if (child.parent) child.parent.detach(child)
    const i = before ? this.children.indexOf(before) : this.children.length
    this.children.splice(i, 0, child)
    this.yoga.insertChild(child.yoga, i)
    child.parent = this
  }

  detach(child: HostNode): void {
    const i = this.children.indexOf(child)
    if (i < 0) return
    this.children.splice(i, 1)
    this.yoga.removeChild(child.yoga)
    child.parent = null
  }

  free(): void {
    if (this.freed) return
    this.freed = true
    for (const c of this.children) {
      this.yoga.removeChild(c.yoga)
      c.free()
    }
    this.yoga.free()
  }

  /** Copies yoga results into absolute rectangles. */
  place(ox: number, oy: number, clip: Rect): void {
    const l = this.yoga.getComputedLayout()
    this.rect = { x: ox + Math.round(l.left), y: oy + Math.round(l.top), w: Math.round(l.width), h: Math.round(l.height) }
    this.clip = intersect(clip, this.rect)
    const b = this.props.border !== undefined ? 1 : 0
    const inner = b ? intersect(this.clip, { x: this.rect.x + 1, y: this.rect.y + 1, w: this.rect.w - 2, h: this.rect.h - 2 }) : this.clip
    for (const c of this.children) if (!c.props.hidden) c.place(this.rect.x, this.rect.y, inner)
  }

  paint(ctx: PaintContext): void {
    if (this.props.hidden || this.clip.w <= 0 || this.clip.h <= 0) return
    const { rect, clip, props: p } = this
    const local: PaintContext = { ...ctx, rect, clip }
    if (this.type === 'h-text') {
      const lines = this.layoutText(toLine(p.spans ?? ''), rect.w)
      lines.forEach((l, i) => paintLine(ctx.buf, rect.x, rect.y + i, l, clip))
      return
    }
    if (this.type === 'h-canvas') {
      p.paint?.(local)
      return
    }
    if (p.bg !== undefined) ctx.buf.fill(rect, { bg: p.bg }, ' ', clip)
    if (p.border !== undefined) paintBorder(ctx.buf, rect, p.border, clip, p.title, p.titleRight)
    for (const c of this.children) c.paint(ctx)
    p.overlay?.(local)
  }

  hit(x: number, y: number): HostNode | null {
    const c = this.clip
    if (this.props.hidden || x < c.x || y < c.y || x >= c.x + c.w || y >= c.y + c.h) return null
    for (let i = this.children.length - 1; i >= 0; i--) {
      const h = this.children[i]!.hit(x, y)
      if (h) return h
    }
    return this
  }
}

export function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  return { x, y, w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x), h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y) }
}

function paintBorder(buf: CellBuffer, r: Rect, fg: Color, clip: Rect, title?: Line, right?: Line): void {
  if (r.w < 2 || r.h < 2) return
  const s = { fg }
  const bar = '─'.repeat(r.w - 2)
  buf.text(r.x, r.y, `╭${bar}╮`, s, clip)
  buf.text(r.x, r.y + r.h - 1, `╰${bar}╯`, s, clip)
  for (let y = r.y + 1; y < r.y + r.h - 1; y++) {
    buf.setCell(r.x, y, '│', 1, s, clip)
    buf.setCell(r.x + r.w - 1, y, '│', 1, s, clip)
  }
  if (title && r.w > 8) paintLine(buf, r.x + 2, r.y, [{ text: ' ' }, ...truncateLine(title, r.w - 6), { text: ' ' }], clip)
  if (right) {
    const w = lineWidth(right) + 2
    if (w + 6 < r.w) paintLine(buf, r.x + r.w - 2 - w, r.y, [{ text: ' ' }, ...right, { text: ' ' }], clip)
  }
}
