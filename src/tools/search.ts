import { statSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { L } from '../core/i18n.ts'
import { displayPath, expandPath } from '../permission/paths.ts'
import { run } from './process.ts'
import { defineTool, shorten, ToolError } from './tool.ts'

let rg: string | undefined
export async function ripgrep(): Promise<string> {
  if (rg) return rg
  try {
    rg = (await import('@vscode/ripgrep')).rgPath
    statSync(rg)
  } catch {
    // Unsupported platform or skipped optional package: use one from PATH.
    rg = 'rg'
  }
  return rg
}

const MISSING = 'ripgrep is not available. Install it (https://github.com/BurntSushi/ripgrep) or use bash with grep.'
async function rgRun(args: string[], cwd: string, signal?: AbortSignal) {
  const r = await run(await ripgrep(), ['--no-config', ...args], { cwd, ...(signal ? { signal } : {}), timeoutMs: 30_000, maxBytes: 8 * 1024 * 1024 }).catch(e => {
    throw new ToolError(e.code === 'ENOENT' ? MISSING : e.message)
  })
  if (r.timedOut) throw new ToolError('The search took longer than 30 s. Narrow the path or the pattern.')
  // 1 means no match; 2 can still carry results when single files were unreadable.
  if (r.code === 2 && !r.stdout) throw new ToolError(r.stderr.trim() || 'ripgrep failed')
  return r.stdout
}

const BASE = ['--hidden', '--color', 'never']
/** Must come last: among globs the later one wins. */
const NO_GIT = ['--glob', '!.git']

/** Every file ripgrep would search, for completion and glob. */
export async function listFiles(cwd: string, globs: string[] = [], signal?: AbortSignal): Promise<string[]> {
  const out = await rgRun(['--files', '--null', ...BASE, ...globs.flatMap(g => ['--glob', g]), ...NO_GIT], cwd, signal)
  return out.split('\0').filter(Boolean)
}

function dirOf(p: string | undefined, cwd: string): string {
  const d = expandPath(p ?? '.', cwd)
  const st = statSync(d, { throwIfNoEntry: false })
  if (!st) throw new ToolError(`Not found: ${p}`)
  return d
}

export const globTool = defineTool({
  name: 'glob',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  label: 'Glob',
  description: `Find files by name, newest first.

- Patterns: "**/*.test.ts", "src/**/index.*", "*.{json,yaml}". A pattern without "/" matches at every depth.
- Files ignored by .gitignore are left out.
- Use grep to search inside files.`,
  input: z.object({ pattern: z.string().min(1).describe('Glob pattern'), path: z.string().optional().describe('Directory to search (default: working directory)') }),
  parallel: true,
  title: i => i.pattern + (i.path ? ` · ${i.path}` : ''),
  access: (i, c) => ({ kind: 'read', paths: [expandPath(i.path ?? '.', c.cwd)] }),
  async run(i, ctx) {
    const dir = dirOf(i.path, ctx.cwd)
    if (path.isAbsolute(i.pattern) || i.pattern.startsWith('!')) throw new ToolError('Give a relative pattern, and the directory in path')
    const files = await listFiles(dir, [i.pattern], ctx.signal)
    const withTime = files.map(f => ({ f: path.join(dir, f), t: statSync(path.join(dir, f), { throwIfNoEntry: false })?.mtimeMs ?? 0 })).sort((a, b) => b.t - a.t)
    const shown = withTime.slice(0, 200).map(x => displayPath(x.f, ctx.cwd))
    return {
      text: shown.length ? shown.join('\n') + (files.length > 200 ? `\n[… ${files.length - 200} more; use a narrower pattern]` : '') : 'No files match',
      display: { kind: 'summary', text: L(`找到 ${files.length} 个文件`, `Found ${files.length} files`) },
    }
  },
})

export const grepTool = defineTool({
  name: 'grep',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  label: 'Grep',
  description: `Search file contents with a regular expression (ripgrep syntax).

- output "files" (default) lists matching files, "content" shows matching lines with file and line number, "count" gives the number of matching lines per file.
- Start with "files" for a broad question; use "content" with context when you need to see the code.
- Escape braces and other special characters: "interface\\\\{\\\\}". Set fixed for plain text.
- Files ignored by .gitignore are left out.`,
  input: z.object({
    pattern: z.string().min(1).describe('Regular expression'),
    path: z.string().optional().describe('File or directory (default: working directory)'),
    glob: z.string().optional().describe('Only search files matching this glob, e.g. "*.{ts,tsx}"'),
    output: z.enum(['files', 'content', 'count']).optional(),
    context: z.number().int().min(0).max(20).optional().describe('Lines before and after each match (content only)'),
    ignore_case: z.boolean().optional(),
    fixed: z.boolean().optional().describe('Treat the pattern as plain text'),
    multiline: z.boolean().optional().describe('Let the pattern span lines'),
    limit: z.number().int().min(1).max(2000).optional().describe('Most lines to return (default 200)'),
  }),
  parallel: true,
  title: i => `${i.pattern}${i.glob ? ` · ${i.glob}` : ''}${i.path ? ` · ${i.path}` : ''}`,
  access: (i, c) => ({ kind: 'read', paths: [expandPath(i.path ?? '.', c.cwd)] }),
  async run(i, ctx) {
    const at = dirOf(i.path, ctx.cwd)
    const mode = i.output ?? 'files'
    const rel = path.relative(ctx.cwd, at) || '.'
    const target = rel.startsWith('..') ? at : rel
    const out = await rgRun(
      [
        ...BASE, ...(mode === 'files' ? ['--files-with-matches', '--sortr', 'modified'] : mode === 'count' ? ['--count', '--with-filename'] : ['--line-number', '--with-filename', '--no-heading', '--max-columns', '500', '--max-columns-preview']),
        ...(mode === 'content' && i.context ? ['--context', String(i.context)] : []), ...(i.ignore_case ? ['--ignore-case'] : []), ...(i.fixed ? ['--fixed-strings'] : []), ...(i.multiline ? ['--multiline', '--multiline-dotall'] : []),
        ...(i.glob ? ['--glob', i.glob] : []), ...NO_GIT, '--regexp', i.pattern, '--', target,
      ],
      ctx.cwd,
      ctx.signal,
    )
    const lines = out.split('\n').filter(Boolean).map(l => l.replace(/^\.[\\/]/, ''))
    const limit = i.limit ?? 200
    const n = lines.length
    return {
      text: n ? shorten(lines.slice(0, limit).join('\n'), 16_000, ctx, 'narrow the search') + (n > limit ? `\n[… ${n - limit} more lines; narrow the search or raise limit]` : '') : 'No matches',
      display: { kind: 'summary', text: mode === 'content' ? L(`${n} 行匹配`, `${n} lines`) : L(`${n} 个文件`, `${n} files`) },
    }
  },
})
