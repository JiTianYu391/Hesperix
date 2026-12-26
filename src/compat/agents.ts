import path from 'node:path'
import type { Workspace } from '../core/workspace.ts'
import { list, readMarkdown, str } from './markdown-file.ts'
import { firstOfName, markdownFiles, type Place, places, type Report, type Scope } from './sources.ts'

export interface AgentDef {
  name: string
  description: string
  file: string
  scope: Scope
  prompt: string
  /** Names as written in the file; undefined = all tools. */
  tools?: string[]
  disallowed: string[]
  /** Only a stricter mode is ever taken over. */
  plan: boolean
  maxTurns?: number
  skills: string[]
  /** `provider/model` as configured here. */
  model?: string
  effort?: string
}

const KNOWN = ['name', 'description', 'tools', 'disallowedTools', 'model', 'permissionMode', 'maxTurns', 'skills', 'effort', 'color']

export function loadAgents(ws: Workspace, extra: Place[], report: Report): Map<string, AgentDef> {
  const all: AgentDef[] = []
  for (const p of [...places(ws, 'agents'), ...extra])
    for (const file of markdownFiles(p.dir))
      try {
        const { data, body, warning } = readMarkdown(file)
        if (!Object.keys(data).length) continue
        if (warning) report.warn(file, warning)
        const base = str(data.name) ?? path.basename(file, path.extname(file))
        const description = str(data.description)
        if (!description) {
          report.error(file, 'has no description, so it was not loaded')
          continue
        }
        report.unsupported(file, data, KNOWN)
        const mode = str(data.permissionMode)
        if (mode && mode !== 'plan' && mode !== 'default') report.warn(file, `permissionMode "${mode}" would loosen permissions and is ignored`)
        const model = str(data.model)
        if (model && model !== 'inherit' && !model.includes('/')) report.warn(file, `model "${model}" is a name from another program; the current model is used. Write provider/model to choose one`)
        const turns = Number(data.maxTurns)
        const effort = str(data.effort)
        const tools = list(data.tools)
        all.push({
          name: p.plugin ? `${p.plugin}:${base}` : base, description: description.replace(/\s+/g, ' ').slice(0, 1024), file, scope: p.scope, prompt: p.root ? body.replaceAll('${CLAUDE_PLUGIN_ROOT}', p.root) : body, disallowed: list(data.disallowedTools) ?? [], plan: mode === 'plan', skills: list(data.skills) ?? [],
          ...(tools && !tools.includes('*') ? { tools } : {}),
          ...(turns > 0 ? { maxTurns: turns } : {}),
          ...(model?.includes('/') ? { model } : {}),
          ...(effort ? { effort } : {}),
        })
      } catch (e) {
        report.error(file, `${(e as Error).message}; not loaded`)
      }
  return firstOfName(all, 'agent', report)
}
