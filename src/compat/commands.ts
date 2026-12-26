import path from 'node:path'
import type { Workspace } from '../core/workspace.ts'
import { list, readMarkdown, str } from './markdown-file.ts'
import { firstOfName, markdownFiles, type Place, places, type Report, type Scope } from './sources.ts'

export interface CommandDef {
  name: string
  description: string
  file: string
  scope: Scope
  body: string
  allowedTools: string[]
  argumentHint?: string
  args: string[]
  pluginRoot?: string
}
const KNOWN = ['description', 'argument-hint', 'arguments', 'allowed-tools', 'disable-model-invocation', 'user-invocable', 'name']

export function loadCommands(ws: Workspace, extra: Place[], report: Report): Map<string, CommandDef> {
  const all: CommandDef[] = []
  for (const p of [...places(ws, 'commands'), ...extra])
    for (const file of markdownFiles(p.dir))
      try {
        const { data, body, warning } = readMarkdown(file)
        if (warning) report.warn(file, warning)
        const rel = (path.relative(p.dir, file) || path.basename(file)).replace(/\.md$/i, '').split(path.sep).join(':')
        if (/[\s/()]/.test(rel)) {
          report.error(file, 'has a name that cannot be used as a command')
          continue
        }
        report.unsupported(file, data, KNOWN)
        const hint = str(data['argument-hint'])
        const first = body.split('\n').find(l => l.trim())?.replace(/^#+\s*/, '').slice(0, 100)
        all.push({ name: p.plugin ? `${p.plugin}:${rel}` : rel, description: str(data.description) ?? first ?? '', file, scope: p.scope, body, allowedTools: list(data['allowed-tools']) ?? [], args: list(data.arguments) ?? [], ...(hint ? { argumentHint: hint } : {}), ...(p.root ? { pluginRoot: p.root } : {}) })
      } catch (e) {
        report.error(file, `${(e as Error).message}; not loaded`)
      }
  return firstOfName(all, 'command', report)
}
