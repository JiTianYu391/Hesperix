import { z } from 'zod'
import { L } from '../core/i18n.ts'
import { isReadOnlyGit } from '../permission/shell.ts'
import { MAX_OUTPUT } from './bash.ts'
import { childEnv, plain, run } from './process.ts'
import { defineTool, shorten, ToolError } from './tool.ts'

const OPS = ['status', 'diff', 'log', 'show', 'blame', 'branch', 'add', 'commit', 'switch', 'restore', 'stash', 'fetch', 'pull', 'push', 'merge', 'rebase', 'cherry-pick', 'revert', 'reset', 'tag', 'remote', 'worktree', 'mv', 'ls-files', 'rev-parse'] as const
type Input = { op: (typeof OPS)[number]; args?: string[] | undefined; message?: string | undefined }

const quote = (s: string): string => (/^[\w@%+=:,./~^-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)
const words = (i: Input): string[] => [i.op, ...(i.args ?? []), ...(i.message !== undefined ? ['-m', i.message] : [])]
/** The command as the user would type it; permission rules and the dialog use this text. */
export const gitCommand = (i: Input): string => `git ${words(i).map(quote).join(' ')}`

export const gitTool = defineTool({
  name: 'git',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  label: 'Git',
  description: `Run one git command in the workspace. Reading (status, diff, log, show, blame, …) needs no confirmation.

- op is the git subcommand, args the remaining arguments, one per item: {"op": "diff", "args": ["--staged", "--", "src"]}. No shell is involved, so do not quote.
- Commit: look at status and diff first, add only files that belong to the change, never files that hold secrets. Put the message in message; describe why, in the style of the recent log.
- Commit, push, or change history only when the user asked. push always asks the user. Do not force-push, reset --hard, or skip hooks unless told to.
- There is no editor: commands that would open one (rebase -i, commit without message) fail.
- For pull requests and issues use the platform's own command line tool through bash, if installed.`,
  input: z.object({
    op: z.enum(OPS).describe('git subcommand'),
    args: z.array(z.string()).max(200).optional().describe('Arguments after the subcommand'),
    message: z.string().optional().describe('Message for commit, tag, merge or stash push; may have several lines'),
  }),
  title: i => gitCommand(i).slice(4).split('\n')[0]!,
  access: i => ({ kind: 'command', command: gitCommand(i), ...(isReadOnlyGit(words(i)) ? { readOnly: true } : {}) }),
  parallel: false,
  async run(i, ctx) {
    if (i.op === 'commit' && i.message === undefined && !i.args?.some(a => /^(-m|--message|-F|--file|--no-edit|-C|--fixup)/.test(a))) throw new ToolError('Give the commit message in message')
    const readOnly = isReadOnlyGit(words(i))
    // Repository settings could name programs to run for a diff; reading must never start them.
    const safe = readOnly && /^(diff|log|show)$/.test(i.op) ? ['--no-ext-diff', '--no-textconv'] : []
    const w = words(i)
    const r = await run('git', ['--no-pager', ...(readOnly ? ['-c', 'core.fsmonitor=false', '--no-optional-locks'] : []), w[0]!, ...safe, ...w.slice(1)], {
      cwd: ctx.cwd,
      env: childEnv({ GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'false', GIT_PAGER: 'cat', NO_COLOR: '1' }),
      signal: ctx.signal,
      timeoutMs: 180_000,
      onOutput: t => ctx.progress(plain(t)),
    }).catch(e => {
      throw new ToolError(e.code === 'ENOENT' ? 'git is not installed' : e.message)
    })
    const out = shorten(plain(r.output).trimEnd(), MAX_OUTPUT, ctx, 'limit it with a path, --stat or -n')
    const n = out ? out.split('\n').length : 0
    const status = r.aborted ? '[Interrupted by the user]' : r.timedOut ? '[Stopped after 180 s]' : r.code ? `[Exit code ${r.code}]` : ''
    return {
      text: [out || (status ? '' : i.op === 'status' || i.op === 'diff' ? '(no changes)' : '(done, no output)'), status].filter(Boolean).join('\n'),
      isError: !!status,
      display: { kind: 'summary', text: status ? L(`退出码 ${r.code ?? r.signal}`, `Exit code ${r.code ?? r.signal}`) : n ? L(`${n} 行输出`, `${n} lines`) : L('完成', 'Done') },
    }
  },
})
