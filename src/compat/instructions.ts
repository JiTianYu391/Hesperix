import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { homeDir } from '../core/paths.ts'
import type { Workspace } from '../core/workspace.ts'
import { displayPath, expandPath, insideWorkspace } from '../permission/paths.ts'
import { levels, type Report, type Scope } from './sources.ts'

const MAX_HOPS = 4
const MAX_FILE = 256 * 1024
/** All instruction files together. */
const MAX_TOTAL = 120_000

export interface Instruction {
  file: string
  scope: Scope
  text: string
}

/** Reads one file and puts the content of `@path` references in place of them. */
function expand(file: string, chain: string[], hops: number, allowed: (f: string) => boolean, report: Report): string {
  const text = readFileSync(file, 'utf8').replace(/^\ufeff/, '').replace(/\r\n/g, '\n').replace(/^<!--[\s\S]*?-->\s*/gm, '')
  // References inside code are examples, not imports.
  return text
    .split(/(^(?:```|~~~)[\s\S]*?^(?:```|~~~)[^\n]*$|`[^`\n]+`)/m)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(/(^|[\s(])@((?:~\/|\.{0,2}\/)?[\w.-]+(?:[/\\][\w. -]*[\w-])*(?:\.\w+)?)/g, (all, pre: string, ref: string) => {
            const target = expandPath(ref.replace(/[.,;:]+$/, ''), path.dirname(file))
            const st = statSync(target, { throwIfNoEntry: false })
            if (!st?.isFile()) return all
            const from = displayPath(file, homeDir())
            if (!allowed(target)) {
              report.warn(file, `@${ref} points outside the project and was not loaded`)
              return all
            }
            const real = realpathSync(target)
            if (chain.includes(real)) {
              report.warn(file, `@${ref} refers back to a file that is already being loaded`)
              return all
            }
            if (hops >= MAX_HOPS) {
              report.warn(file, `@${ref} was not loaded: more than ${MAX_HOPS} references deep`)
              return all
            }
            if (st.size > MAX_FILE) {
              report.warn(file, `@${ref} is too large and was not loaded`)
              return all
            }
            report.load('import', ref, from)
            return `${pre}${ref}:\n${expand(target, [...chain, real], hops + 1, allowed, report)}\n`
          }),
    )
    .join('')
    .trim()
}

/** AGENTS.md and CLAUDE.md of the user, then from the repository root down to the working directory. */
export function loadInstructions(ws: Workspace, report: Report): Instruction[] {
  const home = homeDir()
  const files: { file: string; scope: Scope }[] = [
    ...[path.join(home, '.hesperix/AGENTS.md'), path.join(home, '.claude/CLAUDE.md')].map(file => ({ file, scope: 'user' as const })),
    ...levels(ws).reverse().flatMap(d => (d === home ? [] : ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'].map(n => ({ file: path.join(d, n), scope: 'project' as const })))),
  ]
  const seen = new Map<string, string>()
  const out: Instruction[] = []
  let total = 0
  for (const { file, scope } of files) {
    if (!existsSync(file)) continue
    try {
      const real = realpathSync(file)
      // A repository must not pull private files of the user into the conversation.
      if (scope === 'project' && !insideWorkspace(ws.root, real)) {
        report.warn(file, 'is a link to a place outside the project and was not loaded')
        continue
      }
      if (statSync(real).size > MAX_FILE) {
        report.warn(file, 'is too large and was not loaded')
        continue
      }
      const allowed = scope === 'project' ? (f: string) => insideWorkspace(ws.root, f) : () => true
      const text = expand(file, [real], 0, allowed, report)
      if (!text) continue
      const key = createHash('sha256').update(text).digest('hex')
      const same = seen.get(real) ?? seen.get(key)
      if (same) {
        report.info(file, `has the same content as ${same}; loaded once`)
        continue
      }
      seen.set(real, file)
      seen.set(key, file)
      if (total + text.length > MAX_TOTAL) {
        report.warn(file, `was not loaded: project instructions are longer than ${MAX_TOTAL / 1000}k characters together`)
        continue
      }
      total += text.length
      out.push({ file, scope, text })
      report.load('instructions', path.basename(file), file)
    } catch (e) {
      report.error(file, (e as Error).message)
    }
  }
  return out
}

export const instructionsText = (all: Instruction[]): string => all.map(i => `<instructions file=${JSON.stringify(i.file)}>\n${i.text}\n</instructions>`).join('\n\n')
