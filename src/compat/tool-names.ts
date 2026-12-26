import { expandPath } from '../permission/paths.ts'
import { gitCommand } from '../tools/git.ts'

/** Built-in tools under the names that agent files, skills and hooks of other programs use. */
const NAMES: Record<string, string[]> = {
  read: ['Read', 'NotebookRead', 'read_file'],
  write: ['Write', 'write_file'],
  edit: ['Edit', 'replace'],
  multi_edit: ['MultiEdit', 'Edit'],
  // Rules and hooks that guard edits have to see deletions too.
  delete: ['Delete', 'Edit', 'Write'],
  bash: ['Bash', 'Shell', 'run_shell_command'],
  git: ['Bash', 'Shell'],
  glob: ['Glob', 'LS'],
  grep: ['Grep'],
  web_fetch: ['WebFetch'],
  web_search: ['WebSearch'],
  task: ['Task', 'Agent'],
  todo: ['TodoWrite', 'TodoRead'],
  skill: ['Skill'],
}
export const aliasesOf = (tool: string): string[] => [tool, ...(NAMES[tool] ?? [])]

/** Whether a name from a tool list in another program's file means this tool. `Bash(git *)` names the tool as a whole. */
export function names(entry: string, tool: string): boolean {
  const n = entry.replace(/\(.*$/s, '').trim().toLowerCase()
  if (n === '*') return true
  if (n.startsWith('mcp__')) return tool.toLowerCase() === n || tool.toLowerCase().startsWith(`${n.replace(/\*$/, '').replace(/__$/, '')}__`)
  return aliasesOf(tool).some(a => a.toLowerCase() === n)
}

type Input = Record<string, unknown>
export interface ForeignCall {
  name: string
  input: Input
}

/**
 * A call as hooks written for Claude Code expect it. Calls that touch several
 * files become one entry per file, so a hook that checks `file_path` sees all of them.
 */
export function toForeign(tool: string, i: Input, cwd: string): ForeignCall[] {
  const file = (p: unknown) => expandPath(String(p ?? '.'), cwd)
  const drop = (o: Input): Input => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
  switch (tool) {
    case 'read':
      return [{ name: 'Read', input: drop({ file_path: file(i.path), offset: i.offset, limit: i.limit }) }]
    case 'write':
      return [{ name: 'Write', input: { file_path: file(i.path), content: i.content } }]
    case 'edit':
      return [{ name: 'Edit', input: drop({ file_path: file(i.path), old_string: i.old, new_string: i.new, replace_all: i.all }) }]
    case 'multi_edit': {
      const by = new Map<string, Input[]>()
      for (const e of Array.isArray(i.edits) ? (i.edits as Input[]) : []) {
        const f = file(e.path)
        by.set(f, [...(by.get(f) ?? []), drop({ old_string: e.old, new_string: e.new, replace_all: e.all })])
      }
      return [...by].map(([f, edits]) => ({ name: 'MultiEdit', input: { file_path: f, edits } }))
    }
    case 'delete':
      return (Array.isArray(i.paths) ? i.paths : [i.path]).map(p => ({ name: 'Delete', input: { file_path: file(p) } }))
    case 'git':
      return [{ name: 'Bash', input: { command: gitCommand(i as Parameters<typeof gitCommand>[0]) } }]
    case 'bash':
      return [{ name: 'Bash', input: i }]
    case 'glob':
      return [{ name: 'Glob', input: drop({ pattern: i.pattern, path: i.path }) }]
    case 'grep':
      return [{ name: 'Grep', input: i }]
    case 'web_fetch':
      return [{ name: 'WebFetch', input: drop({ url: i.url, prompt: i.prompt }) }]
    case 'web_search':
      return [{ name: 'WebSearch', input: { query: i.query } }]
    case 'task':
      return [{ name: 'Task', input: { description: i.description, prompt: i.prompt, subagent_type: i.agent ?? 'general' } }]
    case 'todo':
      return [{ name: 'TodoWrite', input: i }]
    case 'skill':
      return [{ name: 'Skill', input: drop({ skill: i.name, args: i.arguments }) }]
    default:
      return [{ name: tool, input: i }]
  }
}

/** Turns an input changed by a hook back into ours. Undefined when that is not possible. */
export function fromForeign(tool: string, before: Input, updated: Input): Input | undefined {
  const pick = (map: Record<string, string>): Input => {
    const out: Input = { ...before }
    for (const [theirs, ours] of Object.entries(map)) if (theirs in updated) out[ours] = updated[theirs]
    return out
  }
  switch (tool) {
    case 'read':
      return pick({ file_path: 'path', offset: 'offset', limit: 'limit' })
    case 'write':
      return pick({ file_path: 'path', content: 'content' })
    case 'edit':
      return pick({ file_path: 'path', old_string: 'old', new_string: 'new', replace_all: 'all' })
    case 'task':
      return pick({ description: 'description', prompt: 'prompt', subagent_type: 'agent' })
    case 'skill':
      return pick({ skill: 'name', args: 'arguments' })
    case 'multi_edit':
    case 'delete':
    case 'git':
      return undefined
    default:
      return tool.startsWith('mcp__') ? updated : { ...before, ...updated }
  }
}
