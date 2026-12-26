import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { projectStateDir } from './paths.ts'
import { scrub } from './scrub.ts'

const DAYS = 7
let swept = false
export const outputsDir = (root: string): string => projectStateDir(root, 'outputs')

/** Stores what does not fit into the conversation, so the model can still look it up. */
export function keepOutput(root: string, id: string, text: string): string | undefined {
  const dir = outputsDir(root)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!swept) {
      swept = true
      for (const f of readdirSync(dir)) if (Date.now() - statSync(path.join(dir, f)).mtimeMs > DAYS * 86_400_000) rmSync(path.join(dir, f), { force: true })
    }
    const file = path.join(dir, `${Date.now().toString(36)}-${id.replace(/[^\w-]/g, '').slice(-24) || 'out'}.txt`)
    writeFileSync(file, scrub(text), { mode: 0o600 })
    return file
  } catch {
    // A full disk must not make the call fail.
    return undefined
  }
}
