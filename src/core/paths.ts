import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BRAND, env } from '../brand.ts'

/** The user's home; overridable so tests never touch real settings. */
export const homeDir = (): string => env('HOME') ?? os.homedir()
export const userDir = (...p: string[]): string => path.join(homeDir(), BRAND.configDir, ...p)
export const projectId = (root: string): string => `${path.basename(root).replace(/[^\w.-]/g, '_').slice(0, 40)}-${createHash('sha256').update(root).digest('hex').slice(0, 12)}`
/** Per-project state kept outside the repository, so repository content cannot forge it. */
export const projectStateDir = (root: string, ...p: string[]): string => userDir('projects', projectId(root), ...p)

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`${file}: ${(e as Error).message}`)
  }
}

/** Writes through a temporary file; `secret` files are readable by the owner only. */
export function writeFileAtomic(file: string, data: string, secret = false): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  writeFileSync(tmp, data, { mode: secret ? 0o600 : 0o644 })
  renameSync(tmp, file)
}
export const writeJson = (file: string, v: unknown, secret = false): void => writeFileAtomic(file, `${JSON.stringify(v, null, 2)}\n`, secret)

/** Tightens a secret file that other users can read. Returns true when it had to change something. */
export function secureFile(file: string): boolean {
  if (process.platform === 'win32' || !existsSync(file) || !(statSync(file).mode & 0o077)) return false
  chmodSync(file, 0o600)
  return true
}
