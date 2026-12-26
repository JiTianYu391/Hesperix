import { existsSync } from 'node:fs'
import path from 'node:path'
import { homeDir, readJson } from '../core/paths.ts'
import type { Workspace } from '../core/workspace.ts'
import type { Report, Scope } from './sources.ts'

export interface Settings {
  file: string
  scope: Scope
  /** Directory that `/path` rules refer to. */
  base: string
  permissions: { allow: string[]; ask: string[]; deny: string[] }
  hooks: unknown
  hooksOff: boolean
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/** Permission rules and hooks from settings files, the more specific file last. */
export function loadSettings(ws: Workspace, report: Report): Settings[] {
  const home = homeDir()
  const files: { file: string; scope: Scope; base: string }[] = [{ file: path.join(home, '.claude/settings.json'), scope: 'user', base: path.join(home, '.claude') }]
  if (ws.root !== home) for (const n of ['.claude/settings.json', '.claude/settings.local.json', '.hesperix/settings.json']) files.push({ file: path.join(ws.root, n), scope: 'project', base: ws.root })
  const out: Settings[] = []
  for (const f of files) {
    if (!existsSync(f.file)) continue
    let j: Record<string, unknown> | undefined
    try {
      j = readJson<Record<string, unknown>>(f.file)
    } catch (e) {
      report.error(f.file, (e as Error).message)
      continue
    }
    if (typeof j !== 'object' || j === null || Array.isArray(j)) {
      report.error(f.file, 'is not a JSON object')
      continue
    }
    report.unsupported(f.file, j, ['$schema', 'permissions', 'hooks', 'disableAllHooks'])
    const p = (typeof j.permissions === 'object' && j.permissions !== null ? j.permissions : {}) as Record<string, unknown>
    report.unsupported(`${f.file} (permissions)`, p, ['allow', 'ask', 'deny'])
    out.push({ ...f, permissions: { allow: strings(p.allow), ask: strings(p.ask), deny: strings(p.deny) }, hooks: j.hooks, hooksOff: j.disableAllHooks === true })
    report.load('settings', path.basename(f.file), f.file)
  }
  return out
}
