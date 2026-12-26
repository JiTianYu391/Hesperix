import { L, lang } from '../../core/i18n.ts'
import type { EffortInfo } from '../../providers/effort.ts'
import { BRAND } from '../../brand.ts'
import { clamp01, flowingGradient, shimmer } from '../animation.ts'
import { Attr } from '../buffer.ts'
import { type Color, gradient, mix } from '../color.ts'
import { type Line, lineWidth, truncateLine } from '../spans.ts'
import type { Theme } from '../theme.ts'
import { count, duration } from './format.ts'

/** Original word lists: dusk, stars and sailing. */
const VERBS = {
  en: ['Hesperixing', 'Chasing dusk', 'Charting stars', 'Trimming sails', 'Lighting lanterns', 'Reading the tide', 'Plotting a course', 'Watching the horizon', 'Gathering twilight', 'Weighing anchor', 'Following the evening star', 'Sounding the depths', 'Drifting west', 'Counting constellations', 'Coiling rope', 'Waiting for moonrise', 'Mapping the afterglow', 'Tacking upwind', 'Polishing the sextant', 'Steering by starlight'],
  zh: ['Hesperixing', '追赶暮色', '点亮桅灯', '收拢晚霞', '校准六分仪', '绘制星图', '静候月升', '沿海岸线巡航', '顺着昏星走', '丈量潮汐', '升起风帆', '数着星座', '打捞落日', '眺望地平线', '整理缆绳', '等风来', '夜航中', '辨认北极星', '抛锚测深', '在余晖里赶路'],
}
export function pickVerb(cfg: { add?: string[]; remove?: string[] } | undefined, random: () => number = Math.random): string {
  const all = [...VERBS[lang()].filter(v => !cfg?.remove?.includes(v)), ...(cfg?.add ?? [])]
  return all[Math.floor(random() * all.length)] ?? 'Hesperixing'
}

const STARS = ['·', '✢', '✳', '✶', '✻', '✽']
const PLAIN = ['·', '+', '*', '+']
/** Frames for this platform. ✳ is drawn two cells wide by some Windows terminals. */
export function starFrames(o: { platform: string; plain: boolean }): string[] {
  const f = o.plain ? PLAIN : o.platform === 'win32' ? STARS.filter(s => s !== '✳') : STARS
  return o.plain ? f : [...f, ...f.slice(1, -1).reverse()]
}

export interface WorkState {
  phase: 'waiting' | 'thinking' | 'writing' | 'tool' | 'asking' | 'compacting' | 'retry'
  t0: number
  /** Last time anything arrived from the model. */
  lastData: number
  verb: string
  effort?: string | undefined
  /** End of the last thinking block and how long it took. */
  thought?: { at: number; ms: number } | undefined
  /** Output tokens of this turn as reported by the vendor, never estimated. */
  received?: number | undefined
  retry?: { attempt: number; max: number; until: number; why: string } | undefined
}
export interface WorkStyle {
  theme: Theme
  now: number
  width: number
  animation: boolean
  frames: string[]
  supercode: boolean
  info: EffortInfo | undefined
}

/** Colour of a level by its position in the list, not by its name. */
export function effortColor(t: Theme, info: EffortInfo | undefined, level: string | undefined): Color {
  const i = info?.levels.indexOf(level ?? '') ?? -1
  if (i < 0) return t.muted
  const n = info!.levels.length
  return n === 1 ? t.dusk.at(-1)! : i === n - 1 ? t.sunset[3]! : gradient(t.dusk, n === 2 ? 0 : i / (n - 2))
}
/** A level's name with its colours: still, slowly glinting (second highest) or a sunset gradient (highest). */
export function effortSpans(text: string, t: Theme, info: EffortInfo | undefined, level: string | undefined, now: number, animation: boolean): { line: Line; moving: boolean } {
  const c = effortColor(t, info, level)
  const i = info?.levels.indexOf(level ?? '') ?? -1
  const n = info?.levels.length ?? 0
  if (i >= 0 && n > 1 && i === n - 1) return { line: flowingGradient(text, animation ? now : 0, t.sunset), moving: animation }
  if (i >= 0 && n > 2 && i === n - 2 && animation) return { line: shimmer(text, now, c, mix(c, t.name === 'dark' ? 0x1ffffff : 0x1000000, 0.55), 2600), moving: true }
  return { line: [{ text, style: { fg: c } }], moving: false }
}

/** The line above the input box. Its width does not depend on the frame. */
export function workingLine(w: WorkState, s: WorkStyle): Line {
  const { theme: t, now } = s
  const colors = s.supercode ? t.supercode : t.shimmer
  const quiet = w.phase === 'waiting' || w.phase === 'thinking' || w.phase === 'writing' ? now - w.lastData : 0
  // From ten seconds of silence the line fades to the warning colour within two more.
  const alarm = clamp01((quiet - 10_000) / 2000)
  const tone = (c: Color) => (alarm ? mix(c, t.warning, alarm) : c)
  const star = s.animation ? s.frames[Math.floor(now / 120) % s.frames.length]! : (s.frames.includes('✽') ? '✽' : '*')
  const verb = `${w.verb}…`
  const period = w.phase === 'writing' ? 1300 : 2600
  const head: Line = [{ text: `${star} `, style: { fg: tone(colors.base) } }, ...(s.animation ? shimmer(verb, now, tone(colors.base), tone(colors.glow), period, Attr.bold) : [{ text: verb, style: { fg: tone(colors.base), attrs: Attr.bold } }])]
  const dim = { fg: tone(t.muted) }
  const time: Line = [{ text: duration(now - w.t0), style: dim }]
  const extra: { line: Line; drop: number }[] = [{ line: time, drop: 2 }]
  const say = (text: string, drop: number) => extra.push({ line: [{ text, style: dim }], drop })
  const tokens = () => w.received && say(`↓ ${count(w.received)} tokens`, 1)
  if (alarm) say(L(`${duration(quiet)} 没有收到数据，可能卡住了`, `no data for ${duration(quiet)}, may be stuck`), 3)
  else if (w.phase === 'retry' && w.retry) say(L(`${w.retry.why}，${Math.max(0, Math.ceil((w.retry.until - now) / 1000))}s 后重试 ${w.retry.attempt}/${w.retry.max}`, `${w.retry.why}, retry ${w.retry.attempt}/${w.retry.max} in ${Math.max(0, Math.ceil((w.retry.until - now) / 1000))}s`), 3)
  else if (w.phase === 'asking') say(L('等待确认', 'waiting for you'), 3)
  else if (w.phase === 'compacting') say(L('压缩上下文', 'compacting'), 3)
  else if (w.phase === 'thinking') {
    tokens()
    if (w.effort) extra.push({ line: [{ text: 'thinking with ', style: dim }, ...effortSpans(w.effort, t, s.info, w.effort, now, s.animation).line, { text: ' effort', style: dim }], drop: 3 })
    else say('thinking', 3)
  } else if (w.thought && now - w.thought.at < 3000) say(`thought for ${duration(w.thought.ms)}`, 3)
  else tokens()
  extra.push({ line: [{ text: L('esc 中断', 'esc to interrupt'), style: dim }], drop: 0 })
  if (w.phase === 'thinking' || w.phase === 'waiting') extra.pop()
  // Too narrow: drop the hint, tokens, time and effort in that order; never wrap.
  let parts = extra
  const build = (): Line => (parts.length ? [...head, { text: ' (', style: dim }, ...parts.flatMap((p, i): Line => (i ? [{ text: ' • ', style: dim }, ...p.line] : p.line)), { text: ')', style: dim }] : head)
  let line = build()
  while (parts.length && lineWidth(line) > s.width) {
    const least = Math.min(...parts.map(p => p.drop))
    parts = parts.filter(p => p.drop !== least)
    line = build()
  }
  return truncateLine(line, s.width)
}
export const modeMark = (custom?: string): string => custom || BRAND.mode.mark
