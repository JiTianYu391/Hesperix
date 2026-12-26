import type { AgentEvent, TurnResult } from '../core/events.ts'
import { L } from '../core/i18n.ts'
import { Runtime } from '../core/runtime.ts'
import { userText } from '../core/types.ts'
import { errorAdvice } from '../providers/errors.ts'
import { type Args, UsageError } from './args.ts'
import { pickSession, startModel } from './start.ts'

const readStdin = async (): Promise<string> => {
  if (process.stdin.isTTY) return ''
  let s = ''
  process.stdin.setEncoding('utf8')
  for await (const c of process.stdin) s += c
  return s
}
const out = (s: string): Promise<void> => new Promise(r => void process.stdout.write(s, () => r()))
const err = (s: string): void => void process.stderr.write(`${s}\n`)

export const EXIT = { done: 0, error: 1, usage: 2, incomplete: 3, aborted: 130 } as const
const code = (r: TurnResult): number => (r.reason === 'done' ? EXIT.done : r.reason === 'error' ? EXIT.error : r.reason === 'aborted' ? EXIT.aborted : EXIT.incomplete)

/** Everything this run cost, sub-agents included, when all prices are known. */
const cost = (rt: Runtime): { cost_usd?: number } => {
  const rows = [...rt.ledger.rows.values()]
  return rows.length && rows.every(r => r.cost !== undefined) ? { cost_usd: Number(rows.reduce((a, r) => a + r.cost!, 0).toFixed(6)) } : {}
}

/** One line of stream-json; the shape is documented in the README. */
export function streamLine(e: AgentEvent): Record<string, unknown> | null {
  switch (e.type) {
    case 'text':
    case 'thinking':
      return { type: e.type, delta: e.delta }
    case 'tool_start':
      return { type: 'tool_start', id: e.id, name: e.name, input: e.input }
    case 'tool_end':
      return { type: 'tool_end', id: e.id, name: e.result.name, output: e.result.text, is_error: !!e.result.isError, duration_ms: e.ms }
    case 'usage':
      return { type: 'usage', input_tokens: e.usage.input, output_tokens: e.usage.output }
    case 'retry':
      return { type: 'retry', attempt: e.attempt, delay_ms: Math.round(e.delayMs), error: e.error.message }
    case 'notice':
      return { type: 'notice', level: e.level, text: e.text }
    case 'compact_end':
      return { type: 'compact', ok: e.ok }
    case 'agent': {
      const inner = streamLine(e.event)
      return inner && { type: 'agent', id: e.id, name: e.name, event: inner }
    }
    default:
      return null
  }
}

/** Non-interactive mode. Returns the exit code. */
export async function runPrint(a: Args): Promise<number> {
  const piped = await readStdin()
  const prompt = piped.trim() ? (a.prompt ? `${a.prompt}\n\n<stdin>\n${piped}\n</stdin>` : piped) : a.prompt
  if (!prompt.trim()) throw new UsageError(L('没有任务。用法：hesperix -p "任务"，或用管道传入', 'No task given. Usage: hesperix -p "task", or pipe one in'))
  const rt = new Runtime({
    cwd: a.cwd ?? process.cwd(),
    ask: null,
    allow: a.allow,
    ...(a.mode ? { mode: a.mode } : {}),
    emit(e) {
      if (a.output === 'stream-json') {
        const l = streamLine(e)
        if (l) process.stdout.write(`${JSON.stringify(l)}\n`)
      }
      if (e.type === 'notice') err(e.text)
      else if (e.type === 'retry') err(L(`${errorAdvice(e.error).title}，${Math.ceil(e.delayMs / 1000)} 秒后重试（${e.attempt}/${e.max}）`, `${errorAdvice(e.error).title}; retrying in ${Math.ceil(e.delayMs / 1000)} s (${e.attempt}/${e.max})`))
      else if (e.type === 'tool_end' && e.result.isError && e.result.text.startsWith('Not permitted')) err(`${e.result.name}: ${e.result.text}`)
    },
  })
  await rt.prepare({ trustProject: a.trustProject })
  for (const s of rt.skipped) err(L(`未加载 ${s.kind === 'mcp' ? 'MCP 服务器' : 'hook'} ${s.name}（${s.source}）：还没有批准。在界面里确认一次，或加 --trust-project。`, `Not loaded: ${s.kind === 'mcp' ? 'MCP server' : 'hook'} ${s.name} (${s.source}) has not been approved. Confirm it once in the interface, or pass --trust-project.`))
  if (!rt.trusted) for (const s of rt.eco!.settings) if (s.scope === 'project' && s.permissions.allow.length) err(L(`未应用 ${s.file} 里的放行规则：没有信任这个项目`, `The allow rules in ${s.file} are not applied: this project is not trusted`))
  for (const n of rt.eco!.report.notes) if (n.level === 'error') err(`${n.source}: ${n.text}`)
  const session = pickSession(rt, a)
  for (const n of await startModel(rt, a, session)) err(n)
  if (!rt.selected) throw new UsageError(L('还没有配置模型。先运行 hesperix 或 hesperix provider add，或用 --model 指定。', 'No model is configured. Run hesperix or hesperix provider add first, or pass --model.'))
  const ac = new AbortController()
  const stop = () => ac.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const r = await rt.run((await rt.expand(prompt, ac.signal)) ?? userText(prompt), ac.signal)
  for (const s of rt.mcp?.servers ?? []) if (s.status === 'failed' || s.status === 'auth') err(`MCP ${s.config.name}: ${s.error}`)
  await rt.close()
  if (a.output === 'text') {
    if (r.text) await out(r.text.endsWith('\n') ? r.text : `${r.text}\n`)
  } else {
    await out(
      `${JSON.stringify({
        type: 'result', status: r.reason, result: r.text, session_id: rt.store.id, model: `${rt.selected.ref.provider}/${rt.selected.ref.id}`, steps: r.steps, duration_ms: r.ms,
        usage: { input_tokens: r.usage.input, output_tokens: r.usage.output, cache_read_tokens: r.usage.cacheRead ?? 0, cache_write_tokens: r.usage.cacheWrite ?? 0 },
        ...cost(rt),
        ...(r.error ? { error: { kind: r.error.kind, message: r.error.message, ...(r.error.status ? { http_status: r.error.status } : {}) } } : {}),
      })}\n`,
    )
  }
  if (r.error) {
    const ad = errorAdvice(r.error, rt.selected.endpoint.keyUrl)
    err(`${ad.title}: ${r.error.message}${ad.hint ? `\n${ad.hint}` : ''}`)
  }
  return code(r)
}
