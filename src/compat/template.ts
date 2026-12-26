import type { UserMessage } from '../core/types.ts'

/** Splits arguments like a shell: quotes group words. */
export function splitArgs(s: string): string[] {
  const out: string[] = []
  for (const m of s.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : (m[2] ?? m[3]!))
  return out
}

/** Fills in $ARGUMENTS, $ARGUMENTS[N], $N and $name. Arguments are appended when the text has no place for them. */
export function fillArguments(body: string, args: string, names: string[] = [], vars: Record<string, string> = {}): string {
  const parts = splitArgs(args)
  let used = false
  const text = body.replace(/\\\$|\$\{(\w+)\}|\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS\b|\$(\d+)|\$([A-Za-z_][\w-]*)/g, (all, v: string | undefined, i: string | undefined, n: string | undefined, name: string | undefined) => {
    if (all === '\\$') return '$'
    if (v !== undefined) return vars[v] ?? all
    if (i !== undefined || n !== undefined) {
      used = true
      return parts[Number(i ?? n)] ?? ''
    }
    if (name !== undefined) {
      const at = names.indexOf(name)
      if (at < 0) return all
      used = true
      return parts[at] ?? ''
    }
    used = true
    return args
  })
  return args && !used ? `${text}\n\nARGUMENTS: ${args}` : text
}

const INLINE = /^```!\n([\s\S]*?)\n```$|(?<![\w`])!`([^`\n]+)`/gm

/** Commands embedded as !`cmd` or in a ```! block. */
export const inlineCommands = (body: string): string[] => [...body.matchAll(INLINE)].map(m => m[1] ?? m[2]!)
/** Runs embedded commands in order and puts their output in their place. */
export async function fillCommands(body: string, run: (cmd: string) => Promise<string>): Promise<string> {
  const out: string[] = []
  for (const c of inlineCommands(body)) out.push(await run(c))
  let i = 0
  return body.replace(INLINE, () => out[i++] ?? '')
}

/** A slash command as the user typed it, with the expanded text for the model. */
export const commandMessage = (typed: string, expanded: string): UserMessage => ({ role: 'user', label: typed, blocks: [{ type: 'text', text: expanded }] })
