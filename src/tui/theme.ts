import { type Color, hex, mix } from './color.ts'

export interface Theme {
  name: 'dark' | 'light'
  /** Used when blending over the terminal's own background. */
  background: Color
  text: Color
  muted: Color
  faint: Color
  border: Color
  accent: Color
  success: Color
  error: Color
  warning: Color
  info: Color
  /** Background of hovered and selected rows. */
  hover: Color
  selection: Color
  userBg: Color
  codeBg: Color
  diffAddBg: Color
  diffDelBg: Color
  diffAddMark: Color
  diffDelMark: Color
  thinking: Color
  /** Working line: base colour and the light that sweeps across it. */
  shimmer: { base: Color; glow: Color }
  supercode: { base: Color; glow: Color; border: Color }
  /** Effort ramp, sampled by a level's relative position. */
  dusk: Color[]
  /** Gradient of the model's highest level. */
  sunset: Color[]
  ripple: Color[]
  syntax: Record<'keyword' | 'string' | 'number' | 'comment' | 'function' | 'type' | 'variable' | 'punctuation', Color>
}

const h = hex
export const DARK: Theme = {
  name: 'dark',
  background: h('#16131f'),
  text: h('#e6e1f0'),
  muted: h('#aaa4bc'),
  faint: h('#5f5873'),
  border: h('#4d4663'),
  accent: h('#c3b6ff'),
  success: h('#6fcf97'),
  error: h('#f2788f'),
  warning: h('#f0b264'),
  info: h('#7da7d9'),
  hover: h('#302c48'),
  selection: h('#484272'),
  userBg: h('#262138'),
  codeBg: h('#1e1a2b'),
  diffAddBg: h('#173326'),
  diffDelBg: h('#3b1a26'),
  diffAddMark: h('#6fcf97'),
  diffDelMark: h('#f2788f'),
  thinking: h('#8a80a6'),
  shimmer: { base: h('#d98fb0'), glow: h('#ffe3d0') },
  supercode: { base: h('#a78bfa'), glow: h('#f3eaff'), border: h('#8b5cf6') },
  dusk: ['#7DA7D9', '#5EC4B6', '#F08CAE', '#B06BFA'].map(h),
  sunset: ['#FFD166', '#FF9F5A', '#F0648C', '#A65BF0', '#6A6BF5'].map(h),
  ripple: ['#7C3AED', '#A78BFA', '#E9D5FF'].map(h),
  syntax: {
    keyword: h('#c39bff'), string: h('#8fd6a8'), number: h('#f5b97a'), comment: h('#71698a'),
    function: h('#7fb8f0'), type: h('#6fd3cf'), variable: h('#f0a0b8'), punctuation: h('#a39bb8'),
  },
}

export const LIGHT: Theme = {
  name: 'light',
  background: h('#fbf9fe'),
  text: h('#2a2438'),
  muted: h('#615b76'),
  faint: h('#a49cb8'),
  border: h('#c4bcd6'),
  accent: h('#5943b5'),
  success: h('#1d7f4b'),
  error: h('#b8284a'),
  warning: h('#99600c'),
  info: h('#2f6cab'),
  hover: h('#ebe4f8'),
  selection: h('#d3c4f7'),
  userBg: h('#f0eaf9'),
  codeBg: h('#f4f0fa'),
  diffAddBg: h('#dcf3e4'),
  diffDelBg: h('#fbe0e6'),
  diffAddMark: h('#1d7f4b'),
  diffDelMark: h('#b8284a'),
  thinking: h('#7a7092'),
  shimmer: { base: h('#a8436f'), glow: h('#e79a5b') },
  supercode: { base: h('#6d28d9'), glow: h('#b794f6'), border: h('#7c3aed') },
  dusk: ['#3A6EA8', '#1F8577', '#C0436F', '#8036CC'].map(h),
  sunset: ['#B07400', '#C85A14', '#C22F5E', '#7D30C4', '#4040C0'].map(h),
  ripple: ['#C4B5FD', '#A78BFA', '#7C3AED'].map(h),
  syntax: {
    keyword: h('#7a34c9'), string: h('#1f7a45'), number: h('#a35a00'), comment: h('#8d85a0'),
    function: h('#245fa8'), type: h('#0f7772'), variable: h('#b03360'), punctuation: h('#665d7c'),
  },
}

/** Blends two themes' supercode-tinted chrome colours for fades. */
export const chrome = (t: Theme, on: number): Color => mix(t.border, t.supercode.border, on)

export const themeFor = (name: string | undefined, bg?: { r: number; g: number; b: number }): Theme => {
  if (name === 'light') return LIGHT
  if (name === 'dark' || !bg) return DARK
  return 0.299 * bg.r + 0.587 * bg.g + 0.114 * bg.b > 140 ? LIGHT : DARK
}
