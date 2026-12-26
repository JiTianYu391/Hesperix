import { existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { homeDir } from '../core/paths.ts'
import type { Workspace } from '../core/workspace.ts'

/** Where something was found. Anything from the project may have been written by a stranger. */
export type Scope = 'project' | 'user' | 'plugin'

export interface Note {
  level: 'info' | 'warn' | 'error'
  source: string
  text: string
}
/** Collects what `/doctor` shows: what was loaded, replaced, ignored or broken. */
export class Report {
  readonly notes: Note[] = []
  readonly loaded: { kind: string; name: string; source: string }[] = []
  info(source: string, text: string): void {
    this.notes.push({ level: 'info', source, text })
  }
  warn(source: string, text: string): void {
    this.notes.push({ level: 'warn', source, text })
  }
  error(source: string, text: string): void {
    this.notes.push({ level: 'error', source, text })
  }
  load(kind: string, name: string, source: string): void {
    this.loaded.push({ kind, name, source })
  }
  /** Names every field that has no effect here. */
  unsupported(source: string, data: Record<string, unknown>, known: readonly string[]): void {
    const extra = Object.keys(data).filter(k => !known.includes(k))
    if (extra.length) this.warn(source, `not supported, ignored: ${extra.join(', ')}`)
  }
}

export interface Place {
  dir: string
  scope: Scope
  plugin?: string
  /** Installation directory of that plugin. */
  root?: string
}

/** Directories from the working directory up to the repository root, nearest first. */
export function levels(ws: Workspace): string[] {
  const out: string[] = []
  for (let d = ws.cwd; ; d = path.dirname(d)) {
    out.push(d)
    if (d === ws.root || path.dirname(d) === d) return out
  }
}

/** Existing directories for one kind of thing in order of precedence: project before user, .hesperix before .agents before .claude. */
export function places(ws: Workspace, kind: 'skills' | 'agents' | 'commands'): Place[] {
  const roots = kind === 'skills' ? ['.hesperix', '.agents', '.claude'] : ['.hesperix', '.claude']
  const home = homeDir()
  const out: Place[] = []
  const add = (base: string, scope: Scope) => {
    for (const r of roots) {
      const dir = path.join(base, r, kind)
      if (existsSync(dir) && !out.some(p => p.dir === dir)) out.push({ dir, scope })
    }
  }
  // Someone working right in their home directory has no "project" there.
  for (const d of levels(ws)) if (d !== home) add(d, 'project')
  add(home, 'user')
  return out
}

/** Markdown files below a directory, sorted, with bounded depth. */
export function markdownFiles(dir: string, depth = 4): string[] {
  if (statSync(dir, { throwIfNoEntry: false })?.isFile()) return [dir]
  const out: string[] = []
  const walk = (d: string, left: number) => {
    let names: string[]
    try {
      names = readdirSync(d).sort()
    } catch {
      return
    }
    for (const n of names) {
      if (n.startsWith('.') || n === 'node_modules') continue
      const f = path.join(d, n)
      const st = statSync(f, { throwIfNoEntry: false })
      if (st?.isDirectory() && left > 0) walk(f, left - 1)
      else if (st?.isFile() && n.toLowerCase().endsWith('.md')) out.push(f)
    }
  }
  walk(dir, depth)
  return out
}

/** Keeps the first entry of each name and reports the others. */
export function firstOfName<T extends { name: string; file: string }>(all: T[], kind: string, report: Report): Map<string, T> {
  const map = new Map<string, T>()
  for (const x of all) {
    const had = map.get(x.name)
    if (had) {
      if (had.file !== x.file) report.info(x.file, `${kind} "${x.name}" is replaced by ${had.file}`)
    } else {
      map.set(x.name, x)
      report.load(kind, x.name, x.file)
    }
  }
  return map
}
