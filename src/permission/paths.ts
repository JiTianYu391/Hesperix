import { readlinkSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { homeDir } from '../core/paths.ts'

const fold = (p: string): string => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p)

/** Resolves symlinks of the longest existing prefix, so a path that does not exist yet is judged by where it would land. */
export function resolveReal(p: string): string {
  let cur = path.resolve(p)
  const tail: string[] = []
  let links = 0
  for (;;) {
    try {
      return path.join(realpathSync.native(cur), ...tail)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ELOOP') throw new Error(`Symlink loop: ${p}`)
      // A dangling link still decides where a new file would be created.
      const to = linkTarget(cur)
      if (to !== undefined) {
        if (++links > 40) throw new Error(`Symlink loop: ${p}`)
        cur = path.resolve(path.dirname(cur), to)
        continue
      }
      const parent = path.dirname(cur)
      if (parent === cur) return path.join(cur, ...tail)
      tail.unshift(path.basename(cur))
      cur = parent
    }
  }
}

function linkTarget(p: string): string | undefined {
  try {
    return readlinkSync(p)
  } catch {
    return undefined
  }
}

export function isInside(root: string, target: string): boolean {
  const rel = path.relative(fold(root), fold(target))
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

/** True when a write to `target` would land inside `root` after following symlinks. */
export const insideWorkspace = (root: string, target: string): boolean => isInside(resolveReal(root), resolveReal(target))

export function expandPath(p: string, cwd: string): string {
  if (p === '~') return homeDir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homeDir(), p.slice(2))
  return path.resolve(cwd, p)
}

/** Files that change what runs later (git hooks, agent settings); edits to them always need a question. */
export function isProtected(root: string, target: string): boolean {
  const rel = fold(path.relative(resolveReal(root), resolveReal(target))).split(path.sep)
  return rel.some(s => s === '.git' || s === '.hesperix' || s === '.husky') || /^(\.mcp\.json|\.npmrc|\.envrc)$/.test(rel.at(-1) ?? '') || (rel[0] === '.claude' && !/^(skills|agents|commands)$/.test(rel[1] ?? '')) || rel[0] === '.vscode'
}

export const displayPath = (p: string, cwd: string): string => {
  const rel = path.relative(cwd, p)
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel
  const h = os.homedir()
  return p.startsWith(h + path.sep) ? `~${p.slice(h.length)}` : p
}
