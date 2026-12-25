export type RGB = readonly [number, number, number]
/** Packed 0x1RRGGBB; 0 means "terminal default". */
export type Color = number
export type ColorDepth = 'truecolor' | '256' | '16' | 'none'

export const DEFAULT: Color = 0
export const rgb = (r: number, g: number, b: number): Color => 0x1000000 | (r << 16) | (g << 8) | b
export function hex(h: string): Color {
  return 0x1000000 | parseInt(h.slice(1), 16)
}
export const channels = (c: Color): [number, number, number] => [(c >> 16) & 255, (c >> 8) & 255, c & 255]

export function mix(a: Color, b: Color, t: number): Color {
  if (t <= 0) return a
  if (t >= 1) return b
  const [r1, g1, b1] = channels(a)
  const [r2, g2, b2] = channels(b)
  return rgb(Math.round(r1 + (r2 - r1) * t), Math.round(g1 + (g2 - g1) * t), Math.round(b1 + (b2 - b1) * t))
}

/** Samples a multi-stop gradient at t in [0,1]. */
export function gradient(stops: readonly Color[], t: number): Color {
  if (stops.length === 1) return stops[0]!
  const x = Math.min(1, Math.max(0, t)) * (stops.length - 1)
  const i = Math.min(stops.length - 2, Math.floor(x))
  return mix(stops[i]!, stops[i + 1]!, x - i)
}

const CUBE = [0, 95, 135, 175, 215, 255]
const nearestCube = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.min(5, Math.floor((v - 35) / 40)))
export function to256(c: Color): number {
  const [r, g, b] = channels(c)
  const [cr, cg, cb] = [nearestCube(r), nearestCube(g), nearestCube(b)]
  const dist = (x: number, y: number, z: number) => (x - r) ** 2 + (y - g) ** 2 + (z - b) ** 2
  const gray = Math.min(23, Math.max(0, Math.round(((r + g + b) / 3 - 8) / 10)))
  const gv = 8 + gray * 10
  return dist(gv, gv, gv) < dist(CUBE[cr]!, CUBE[cg]!, CUBE[cb]!) ? 232 + gray : 16 + 36 * cr + 6 * cg + cb
}

const ANSI16: RGB[] = [
  [0, 0, 0], [170, 0, 0], [0, 170, 0], [170, 120, 0], [40, 70, 200], [160, 0, 160], [0, 160, 170], [180, 180, 180],
  [100, 100, 100], [255, 90, 90], [90, 230, 90], [255, 230, 90], [110, 150, 255], [230, 120, 255], [90, 230, 230], [255, 255, 255],
]
export function to16(c: Color): number {
  const [r, g, b] = channels(c)
  let best = 7
  let bd = Infinity
  ANSI16.forEach(([x, y, z], i) => {
    const d = 2 * (x - r) ** 2 + 4 * (y - g) ** 2 + 3 * (z - b) ** 2
    if (d < bd) [bd, best] = [d, i]
  })
  return best
}

export function sgrColor(c: Color, bg: boolean, depth: ColorDepth): string {
  if (depth === 'none') return ''
  if (c === DEFAULT) return bg ? '49' : '39'
  if (depth === 'truecolor') return `${bg ? 48 : 38};2;${(c >> 16) & 255};${(c >> 8) & 255};${c & 255}`
  if (depth === '256') return `${bg ? 48 : 38};5;${to256(c)}`
  const n = to16(c)
  return String((n < 8 ? 30 : 82) + n + (bg ? 10 : 0))
}

export function detectColorDepth(e: NodeJS.ProcessEnv = process.env, isTTY = true): ColorDepth {
  if (e.NO_COLOR) return 'none'
  const forced = e.FORCE_COLOR
  if (forced === '0') return 'none'
  if (forced === '1') return '16'
  if (forced === '2') return '256'
  if (forced === '3') return 'truecolor'
  const term = e.TERM ?? ''
  if (!isTTY || term === 'dumb') return 'none'
  if (/^(truecolor|24bit)$/i.test(e.COLORTERM ?? '')) return 'truecolor'
  if (e.WT_SESSION || /^(iTerm\.app|WezTerm|ghostty|vscode)$/.test(e.TERM_PROGRAM ?? '')) return 'truecolor'
  if (/kitty|ghostty|alacritty|direct/.test(term)) return 'truecolor'
  if (process.platform === 'win32') return 'truecolor'
  if (/256/.test(term) || e.TERM_PROGRAM === 'Apple_Terminal') return '256'
  return '16'
}
