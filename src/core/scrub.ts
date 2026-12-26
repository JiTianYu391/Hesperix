import { loadCredentials } from './config.ts'
import { secretEnvNames } from '../providers/registry.ts'

let cached: { at: number; values: string[] } | undefined
function secrets(): string[] {
  if (cached && Date.now() - cached.at < 5000) return cached.values
  const values = new Set<string>()
  try {
    for (const v of Object.values(loadCredentials())) if (v.length >= 8) values.add(v)
  } catch {
    // Unreadable credentials are reported where they are used.
  }
  for (const n of secretEnvNames()) {
    const v = process.env[n]
    if (v && v.length >= 8) values.add(v)
  }
  cached = { at: Date.now(), values: [...values] }
  return cached.values
}
/** Replaces this program's own keys, so that tool output cannot carry them into the session file or to a model. */
export function scrub(text: string): string {
  let t = text
  for (const s of secrets()) if (t.includes(s)) t = t.split(s).join('[key removed]')
  return t
}
