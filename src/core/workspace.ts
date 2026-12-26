import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'

export interface Workspace {
  cwd: string
  /** The repository that contains cwd, or cwd itself. */
  root: string
  isGit: boolean
}
export function findWorkspace(dir: string): Workspace {
  const cwd = realpathSync(dir)
  for (let d = cwd; ; d = path.dirname(d)) {
    if (existsSync(path.join(d, '.git'))) return { cwd, root: d, isGit: true }
    if (path.dirname(d) === d) return { cwd, root: cwd, isGit: false }
  }
}
