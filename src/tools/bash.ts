import { z } from 'zod'
import { L } from '../core/i18n.ts'
import { childEnv, findShell, plain, run } from './process.ts'
import { defineTool, shorten } from './tool.ts'

const DEFAULT_S = 120
const MAX_S = 600
export const MAX_OUTPUT = 16_000

const firstLine = (s: string): string => {
  const l = s.trim().split('\n')
  return l.length > 1 ? `${l[0]} …` : l[0]!
}

export const bashTool = defineTool({
  name: 'bash',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  label: 'Bash',
  get description() {
    const name = findShell().name
    return `Run a command with ${name} and return its output (stdout and stderr together) and exit code.

- Every call starts in the working directory with a fresh shell: cd, variables and aliases do not carry over. Chain dependent steps with && in one call.
- There is no terminal and no input. Use non-interactive flags (--yes, -m "message"); editors, pagers and prompts will fail.
- The command is stopped after timeout seconds (default ${DEFAULT_S}, at most ${MAX_S}). Start a server in the background with "&" and redirect its output to a file; it is stopped when the session ends.
- Output beyond ${MAX_OUTPUT} characters loses its middle; the full text is then stored in a file that is named in the result. Look things up there with grep or read instead of running the command again.
- Prefer the dedicated tools: read over cat, grep and glob over find and grep, edit over sed, git over plain git commands. They are faster and need fewer confirmations.
- Quote paths that contain spaces. Never run destructive commands (rm -rf, git reset --hard, overwriting redirects) unless the user asked for exactly that.`
  },
  input: z.object({
    command: z.string().min(1).describe('The command line'),
    description: z.string().max(200).optional().describe('What the command does, in a few words, for the user'),
    timeout: z.number().min(1).max(MAX_S).optional().describe(`Seconds until the command is stopped (default ${DEFAULT_S})`),
  }),
  title: i => firstLine(i.command),
  access: i => ({ kind: 'command', command: i.command }),
  parallel: false,
  async run(i, ctx) {
    const sh = findShell()
    const seconds = i.timeout ?? DEFAULT_S
    const r = await run(sh.file, [...sh.args, i.command], {
      cwd: ctx.cwd,
      env: childEnv({ PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', NO_COLOR: '1', TERM: 'dumb' }),
      signal: ctx.signal,
      timeoutMs: seconds * 1000,
      onOutput: t => ctx.progress(plain(t)),
    })
    const out = shorten(plain(r.output).trimEnd(), MAX_OUTPUT, ctx)
    const failed = r.timedOut || r.aborted || r.code !== 0
    const status = r.aborted ? 'Interrupted by the user' : r.timedOut ? `Stopped after ${seconds} s (timeout)` : r.signal ? `Killed by ${r.signal}` : r.code ? `Exit code ${r.code}` : ''
    const lines = out ? out.split('\n').length : 0
    return {
      text: [out || (failed ? '' : '(no output)'), status && `[${status}]`].filter(Boolean).join('\n'),
      isError: failed,
      display: { kind: 'summary', text: failed ? (r.timedOut ? L(`超时（${seconds}s）`, `Timed out (${seconds}s)`) : r.aborted ? L('已中断', 'Interrupted') : L(`退出码 ${r.code ?? r.signal}`, `Exit code ${r.code ?? r.signal}`)) : lines ? L(`${lines} 行输出`, `${lines} lines`) : L('无输出', 'No output') },
    }
  },
})
