import { L } from '../../core/i18n.ts'

/** 9s, 1m 12s, 2h 03m */
export function duration(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}
/** 950, 1.2k, 48k, 1.3M */
export function count(n: number): string {
  if (n < 1000) return String(n)
  if (n < 10_000) return `${(Math.floor(n / 100) / 10).toFixed(1)}k`
  if (n < 1_000_000) return `${Math.floor(n / 1000)}k`
  return `${(Math.floor(n / 100_000) / 10).toFixed(1)}M`
}
export function ago(t: number, now = Date.now()): string {
  const m = Math.floor((now - t) / 60_000)
  if (m < 1) return L('刚刚', 'just now')
  if (m < 60) return L(`${m} 分钟前`, `${m} min ago`)
  const h = Math.floor(m / 60)
  if (h < 24) return L(`${h} 小时前`, `${h} h ago`)
  return L(`${Math.floor(h / 24)} 天前`, `${Math.floor(h / 24)} d ago`)
}
