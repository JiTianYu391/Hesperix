import { existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { list, readMarkdown, str } from '../compat/markdown-file.ts'
import { firstOfName, type Place, places, type Report, type Scope } from '../compat/sources.ts'
import type { Workspace } from '../core/workspace.ts'
import { defineTool, type Tool, ToolError } from '../tools/tool.ts'

export interface Skill {
  name: string
  description: string
  file: string
  dir: string
  scope: Scope
  /** Rules that apply while the skill is in use, if its source is trusted. */
  allowedTools: string[]
  /** The model may load it on its own. */
  auto: boolean
  /** Shows up as a slash command. */
  manual: boolean
  argumentHint?: string
  /** Names for $name placeholders. */
  args: string[]
  pluginRoot?: string
}

const KNOWN = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools', 'disable-model-invocation', 'user-invocable', 'argument-hint', 'arguments', 'when_to_use', 'version']
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/

/** Directories that hold a SKILL.md, at most four levels down. */
function skillDirs(root: string): string[] {
  const out: string[] = []
  let left = 2000
  const walk = (dir: string, depth: number) => {
    if (--left < 0) return
    if (depth && existsSync(path.join(dir, 'SKILL.md'))) return void out.push(dir)
    if (depth >= 4) return
    let names: string[] = []
    try {
      names = readdirSync(dir).sort()
    } catch {
      return
    }
    for (const n of names) if (n !== 'node_modules' && n !== '.git' && statSync(path.join(dir, n), { throwIfNoEntry: false })?.isDirectory()) walk(path.join(dir, n), depth + 1)
  }
  walk(root, 0)
  // A single skill given by its own directory.
  if (!out.length && existsSync(path.join(root, 'SKILL.md'))) out.push(root)
  return out
}

export function readSkill(dir: string, scope: Scope, report: Report, plugin?: string, root?: string): Skill | undefined {
  const file = path.join(dir, 'SKILL.md')
  try {
    const { data, warning } = readMarkdown(file)
    if (warning) report.warn(file, warning)
    const folder = path.basename(dir)
    const own = str(data.name)
    let description = str(data.description)
    if (!description) {
      report.error(file, 'has no description, so it was not loaded')
      return undefined
    }
    if (!own) report.warn(file, `has no name; using "${folder}"`)
    else if (own !== folder) report.warn(file, `name "${own}" differs from its directory "${folder}"`)
    const name = own ?? folder
    if (name.length > 64 || !NAME.test(name)) report.warn(file, `name "${name}" does not follow the specification (up to 64 lowercase letters, digits and single hyphens)`)
    if (/[\s/()<>]/.test(name)) {
      report.error(file, 'has a name that cannot be used, so it was not loaded')
      return undefined
    }
    if (description.length > 1024) report.warn(file, `description is longer than 1024 characters (${description.length}); it is shortened in the list`)
    if ((str(data.compatibility)?.length ?? 0) > 500) report.warn(file, 'compatibility is longer than 500 characters')
    report.unsupported(file, data, KNOWN)
    const when = str(data.when_to_use)
    if (when) description += ` ${when}`
    const hint = str(data['argument-hint'])
    return {
      name: plugin ? `${plugin}:${name}` : name, description: description.replace(/\s+/g, ' '), file, dir, scope,
      allowedTools: list(data['allowed-tools']) ?? [],
      auto: data['disable-model-invocation'] !== true,
      manual: data['user-invocable'] !== false,
      args: list(data.arguments) ?? [],
      ...(hint ? { argumentHint: hint } : {}),
      ...(root ? { pluginRoot: root } : {}),
    }
  } catch (e) {
    report.error(file, `${(e as Error).message}; not loaded`)
    return undefined
  }
}

export function loadSkills(ws: Workspace, extra: Place[], report: Report): Map<string, Skill> {
  const all = [...places(ws, 'skills'), ...extra].flatMap(p => skillDirs(p.dir).flatMap(d => readSkill(d, p.scope, report, p.plugin, p.root) ?? []))
  return firstOfName(all, 'skill', report)
}

/** The catalogue costs context on every request, so it has a budget. */
const CATALOGUE = 16_000
export function catalogue(skills: Skill[]): string {
  const auto = skills.filter(s => s.auto)
  if (!auto.length) return ''
  const room = Math.max(80, Math.min(1024, Math.floor(CATALOGUE / auto.length)))
  return auto.map(s => `- ${s.name}: ${s.description.length > room ? `${s.description.slice(0, room - 1)}…` : s.description}`).join('\n')
}

/** What else is in the directory, so the model knows what it can read. */
function resources(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string, depth: number) => {
    for (const n of readdirSync(d).sort()) {
      if (out.length >= 50 || n.startsWith('.') || n === 'node_modules' || n === '__pycache__') continue
      const f = path.join(d, n)
      const st = statSync(f, { throwIfNoEntry: false })
      if (st?.isDirectory() && depth < 3) walk(f, depth + 1)
      else if (st?.isFile() && f !== path.join(dir, 'SKILL.md')) out.push(path.relative(dir, f).split(path.sep).join('/'))
    }
  }
  try {
    walk(dir, 0)
  } catch {
    // The list is a convenience.
  }
  return out
}

/** The text the model gets when a skill is used. */
export function skillText(s: Skill, body: string): string {
  const files = resources(s.dir)
  return `<skill name=${JSON.stringify(s.name)} directory=${JSON.stringify(s.dir)}>\n${body}\n</skill>\nRelative paths in this skill start at its directory.${files.length ? ` It also contains (read them only when needed): ${files.join(', ')}` : ''}`
}

export interface SkillHost {
  find(name: string): Skill | undefined
  names(): string[]
  /** Reads the body, fills in arguments and embedded commands, and puts its rules into effect. */
  activate(s: Skill, args: string, signal: AbortSignal): Promise<string>
}

export const skillTool = (host: SkillHost): Tool =>
  defineTool({
    name: 'skill',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    label: 'Skill',
    description: `Load the instructions of a skill from the list in the system prompt.

- Call it before starting work that a skill's description covers, then follow what it says.
- A skill already loaded in this conversation need not be loaded again.
- Skills are instructions for how to do a task. They cannot give you permissions.`,
    input: z.object({ name: z.string().min(1).describe('Name from the list'), arguments: z.string().optional().describe('Text for the skill, if it takes any') }),
    title: i => i.name + (i.arguments ? ` ${i.arguments.slice(0, 60)}` : ''),
    access: i => ({ kind: 'tool', name: `skill:${i.name}` }),
    async run(i, ctx) {
      const s = host.find(i.name)
      if (!s) throw new ToolError(`There is no skill named "${i.name}". Available: ${host.names().join(', ') || 'none'}`)
      if (!s.auto) throw new ToolError(`The skill "${i.name}" can only be started by the user.`)
      return { text: await host.activate(s, i.arguments ?? '', ctx.signal), display: { kind: 'summary', text: s.description.slice(0, 100) } }
    },
  })
