export type Lang = 'zh' | 'en'
let current: Lang = 'en'

export function detectLang(e: NodeJS.ProcessEnv = process.env): Lang {
  const v = e.LC_ALL || e.LC_MESSAGES || e.LANG || Intl.DateTimeFormat().resolvedOptions().locale
  return /^zh/i.test(v) ? 'zh' : 'en'
}
export const setLang = (l: Lang): void => {
  current = l
}
export const lang = (): Lang => current
/** Picks the text for the active language. */
export const L = (zh: string, en: string): string => (current === 'zh' ? zh : en)
export const pick = (o: { zh: string; en: string }): string => o[current]
