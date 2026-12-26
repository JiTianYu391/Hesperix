import { createHash } from 'node:crypto'
import { projectStateDir, readJson, writeJson } from '../core/paths.ts'

interface State {
  trusted?: boolean
  /** Fingerprint of a command → whether the user lets it run. */
  items?: Record<string, boolean>
}

/** Sorted keys, so that reordering a file is not a change but every other edit is. */
export const stable = (v: unknown): string =>
  JSON.stringify(v, (_, x: unknown) => (typeof x === 'object' && x !== null && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x))
export const fingerprint = (kind: string, v: unknown): string => `${kind}:${createHash('sha256').update(stable(v)).digest('hex').slice(0, 32)}`

/** What the user decided about one project. Kept outside the repository, so the repository cannot forge it. */
export class Trust {
  private readonly file: string
  constructor(root: string) {
    this.file = projectStateDir(root, 'trust.json')
  }
  private read(): State {
    return readJson<State>(this.file) ?? {}
  }
  get trusted(): boolean {
    return this.read().trusted === true
  }
  trust(): void {
    writeJson(this.file, { ...this.read(), trusted: true }, true)
  }
  /** undefined = never asked, or changed since. */
  decision(key: string): boolean | undefined {
    return this.read().items?.[key]
  }
  decide(key: string, ok: boolean): void {
    const s = this.read()
    writeJson(this.file, { ...s, items: { ...s.items, [key]: ok } }, true)
  }
}
