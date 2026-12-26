import { aliasesOf, fromForeign, toForeign } from '../compat/tool-names.ts'
import { fingerprint } from '../compat/trust.ts'
import type { Report, Scope } from '../compat/sources.ts'
import type { HookRunner, PreToolResult } from '../core/hooks.ts'
import { L } from '../core/i18n.ts'
import { type Access, parseRule, ruleMatches } from '../permission/rules.ts'
import { childEnv, findShell, run } from '../tools/process.ts'

export const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'] as const
export type HookEvent = (typeof EVENTS)[number]

export interface Hook {
  event: HookEvent
  matcher: string
  command: string
  args?: string[]
  /** Permission-rule syntax that narrows the calls further. */
  if?: string
  timeoutMs: number
  async: boolean
  source: string
  scope: Scope
  /** Installation directory when it came with a plugin. */
  pluginRoot?: string
  /** Changes with any detail of the hook, so an edited hook is asked about again. */
  key: string
  on: boolean
}

const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Reads the `hooks` object of a settings file. Anything that cannot run here is reported. */
export function parseHooks(raw: unknown, from: { source: string; scope: Scope; pluginRoot?: string }, report: Report): Hook[] {
  if (raw === undefined || raw === null) return []
  if (!obj(raw)) {
    report.error(from.source, 'hooks is not an object')
    return []
  }
  const out: Hook[] = []
  for (const [event, groups] of Object.entries(raw)) {
    if (!EVENTS.includes(event as HookEvent)) {
      report.warn(from.source, `hook event ${event} is not supported and will not run`)
      continue
    }
    if (!Array.isArray(groups)) {
      report.error(from.source, `hooks.${event} is not a list`)
      continue
    }
    for (const g of groups) {
      if (!obj(g) || !Array.isArray(g.hooks)) {
        report.error(from.source, `an entry of hooks.${event} has no "hooks" list`)
        continue
      }
      for (const h of g.hooks) {
        if (!obj(h) || h.type !== 'command' || typeof h.command !== 'string' || !h.command.trim()) {
          report.warn(from.source, `a ${event} hook of type "${obj(h) ? String(h.type) : '?'}" is not supported and will not run`)
          continue
        }
        report.unsupported(`${from.source} (${event})`, h, ['type', 'command', 'args', 'timeout', 'async', 'if', 'statusMessage'])
        const matcher = typeof g.matcher === 'string' ? g.matcher : ''
        const args = Array.isArray(h.args) ? h.args.map(String) : undefined
        const cond = typeof h.if === 'string' ? h.if : undefined
        const timeout = Number(h.timeout)
        out.push({
          event: event as HookEvent, matcher, command: h.command, ...(args ? { args } : {}), ...(cond ? { if: cond } : {}),
          timeoutMs: (timeout > 0 ? timeout : event === 'UserPromptSubmit' ? 30 : 600) * 1000, async: h.async === true, on: from.scope !== 'project', ...from,
          key: fingerprint('hook', { event, matcher, h }),
        })
      }
    }
  }
  return out
}

export function matches(matcher: string, candidates: string[]): boolean {
  if (!matcher || matcher === '*') return true
  if (/^[\w ,|-]+$/.test(matcher)) {
    const all = matcher.split(/[|,]/).map(s => s.trim())
    return candidates.some(c => all.includes(c))
  }
  try {
    const re = new RegExp(matcher)
    return candidates.some(c => re.test(c))
  } catch {
    // A hook that guards something must not vanish because of a typo.
    return true
  }
}

interface Outcome {
  hook: Hook
  code: number | null
  json?: Record<string, unknown>
  stdout: string
  stderr: string
  failed?: string
}

export interface HookContext {
  cwd: string
  root: string
  session(): { id: string; file: string }
  mode(): string
  notice(level: 'info' | 'warn', text: string): void
  /** What a call needs permission for; used by `if`. */
  access(tool: string, input: Record<string, unknown>): Access | undefined
}

const MODES: Record<string, string> = { plan: 'plan', default: 'default', 'accept-edits': 'acceptEdits', bypass: 'bypassPermissions' }

export class Hooks implements HookRunner {
  readonly list: Hook[]
  private readonly c: HookContext
  constructor(list: Hook[], c: HookContext) {
    this.list = list
    this.c = c
  }

  /** The same hooks for an agent that works in a copy of the project. */
  at(cwd: string): Hooks {
    return new Hooks(this.list, { ...this.c, cwd })
  }

  private pick(event: HookEvent, candidates: string[] | null): Hook[] {
    const seen = new Set<string>()
    return this.list.filter(h => {
      if (!h.on || h.event !== event || (candidates && !matches(h.matcher, candidates))) return false
      // The same command from two files runs once.
      const id = JSON.stringify([h.command, h.args, h.if, h.pluginRoot])
      return !seen.has(id) && !!seen.add(id)
    })
  }

  private async exec(h: Hook, data: Record<string, unknown>, signal: AbortSignal): Promise<Outcome> {
    const s = this.c.session()
    const stdin = JSON.stringify({ session_id: s.id, transcript_path: s.file, cwd: this.c.cwd, permission_mode: MODES[this.c.mode()] ?? 'default', hook_event_name: h.event, ...data })
    const vars: Record<string, string> = { CLAUDE_PROJECT_DIR: this.c.root, HESPERIX_PROJECT_DIR: this.c.root, ...(h.pluginRoot ? { CLAUDE_PLUGIN_ROOT: h.pluginRoot } : {}) }
    const fill = (t: string) => t.replace(/\$\{(CLAUDE_PLUGIN_ROOT|CLAUDE_PROJECT_DIR)\}/g, (all, k: string) => vars[k] ?? all)
    const sh = findShell()
    try {
      const r = await run(h.args ? fill(h.command) : sh.file, h.args ? h.args.map(fill) : [...sh.args, h.pluginRoot ? fill(h.command) : h.command], { cwd: this.c.cwd, env: childEnv(vars), stdin, signal, timeoutMs: h.timeoutMs, maxBytes: 512 * 1024 })
      const out: Outcome = { hook: h, code: r.code, stdout: r.stdout.trim(), stderr: r.stderr.trim() }
      if (r.timedOut) out.failed = L(`超过 ${h.timeoutMs / 1000} 秒`, `took longer than ${h.timeoutMs / 1000} s`)
      else if (r.code !== 0 && r.code !== 2 && !signal.aborted) out.failed = L(`退出码 ${r.code}`, `exit code ${r.code}`) + (out.stderr ? `: ${out.stderr.split('\n')[0]!.slice(0, 200)}` : '')
      if (r.code === 0 && out.stdout.startsWith('{')) {
        try {
          const j: unknown = JSON.parse(out.stdout)
          if (obj(j)) out.json = j
        } catch {
          // Plain text that happens to start with a brace.
        }
      }
      return out
    } catch (e) {
      return { hook: h, code: null, stdout: '', stderr: '', failed: (e as Error).message }
    }
  }

  private async fire(event: HookEvent, candidates: string[] | null, data: Record<string, unknown>, signal: AbortSignal, keep: (h: Hook) => boolean = () => true): Promise<Outcome[]> {
    const hooks = this.pick(event, candidates).filter(keep)
    const waiting = hooks.filter(h => !h.async)
    for (const h of hooks) if (h.async) void this.exec(h, data, new AbortController().signal)
    const all = await Promise.all(waiting.map(h => this.exec(h, data, signal)))
    for (const o of all) {
      if (o.failed) this.c.notice('warn', L(`${event} hook 出错（${o.hook.command.slice(0, 60)}）：${o.failed}`, `${event} hook failed (${o.hook.command.slice(0, 60)}): ${o.failed}`))
      if (typeof o.json?.systemMessage === 'string') this.c.notice('info', o.json.systemMessage)
    }
    return all
  }

  /** Why an outcome stops things, if it does. */
  private static block(o: Outcome): string | undefined {
    if (o.code === 2) return o.stderr || L('没有说明原因', 'no reason given')
    if (o.json?.continue === false) return String(o.json.stopReason ?? L('没有说明原因', 'no reason given'))
    if (o.json?.decision === 'block' || o.json?.decision === 'deny') return String(o.json.reason ?? L('没有说明原因', 'no reason given'))
    return undefined
  }
  private static specific(o: Outcome): Record<string, unknown> {
    return obj(o.json?.hookSpecificOutput) ? o.json.hookSpecificOutput : {}
  }
  private static context(all: Outcome[]): string {
    return all.map(o => Hooks.specific(o).additionalContext).filter((x): x is string => typeof x === 'string' && !!x.trim()).join('\n').slice(0, 10_000)
  }

  private applies(tool: string, input: Record<string, unknown>): (h: Hook) => boolean {
    return h => {
      if (!h.if) return true
      const r = parseRule(h.if, 'ask', h.source, this.c.root)
      const a = this.c.access(tool, input)
      // When in doubt the hook runs.
      return !('rule' in r) || !a || ruleMatches(r.rule, a, this.c.cwd)
    }
  }

  async preToolUse(tool: string, input: Record<string, unknown>, id: string, signal: AbortSignal): Promise<PreToolResult> {
    if (!this.pick('PreToolUse', aliasesOf(tool)).length) return {}
    const calls = toForeign(tool, input, this.c.cwd)
    const out: PreToolResult = {}
    const notes: string[] = []
    let allows = 0
    for (const call of calls) {
      const all = await this.fire('PreToolUse', [...aliasesOf(tool), call.name], { tool_name: call.name, tool_input: call.input, tool_use_id: id }, signal, this.applies(tool, input))
      let allowed = false
      for (const o of all) {
        const s = Hooks.specific(o)
        const why = Hooks.block(o) ?? (s.permissionDecision === 'deny' ? String(s.permissionDecisionReason ?? L('没有说明原因', 'no reason given')) : undefined)
        if (why !== undefined) return { deny: why }
        if (s.permissionDecision === 'ask') out.decision = 'ask'
        else if (s.permissionDecision === 'allow' || o.json?.decision === 'approve') allowed = true
        if (obj(s.updatedInput)) {
          const next = fromForeign(tool, out.input ?? input, s.updatedInput)
          if (next) out.input = next
          else this.c.notice('warn', L(`hook 想改写 ${tool} 的参数，这个工具不支持，已忽略`, `A hook tried to change the arguments of ${tool}, which is not supported; ignored`))
        }
      }
      if (allowed) allows++
      const c = Hooks.context(all)
      if (c) notes.push(c)
    }
    // Several files: every one of them has to be allowed.
    if (!out.decision && allows && allows === calls.length) out.decision = 'allow'
    if (notes.length) out.context = notes.join('\n')
    return out
  }

  async postToolUse(tool: string, input: Record<string, unknown>, id: string, output: { text: string; isError: boolean }, signal: AbortSignal): Promise<{ context?: string; stop?: string }> {
    // As in Claude Code, this event is for calls that worked.
    if (output.isError || !this.pick('PostToolUse', aliasesOf(tool)).length) return {}
    const notes: string[] = []
    let stop: string | undefined
    for (const call of toForeign(tool, input, this.c.cwd)) {
      const response = tool === 'bash' || tool === 'git' ? { stdout: output.text, stderr: '', interrupted: false } : { ...(call.input.file_path ? { filePath: call.input.file_path } : {}), success: true, content: output.text }
      const all = await this.fire('PostToolUse', [...aliasesOf(tool), call.name], { tool_name: call.name, tool_input: call.input, tool_response: response, tool_use_id: id }, signal, this.applies(tool, input))
      for (const o of all) {
        if (o.json?.continue === false) stop = Hooks.block(o)!
        else {
          const why = Hooks.block(o)
          if (why !== undefined) notes.push(why)
        }
        if (Hooks.specific(o).updatedToolOutput !== undefined) this.c.notice('warn', L('hook 的 updatedToolOutput 不受支持，已忽略', 'updatedToolOutput from a hook is not supported; ignored'))
      }
      const c = Hooks.context(all)
      if (c) notes.push(c)
    }
    if (stop !== undefined) this.c.notice('warn', L(`hook 停止了任务：${stop}`, `A hook stopped the work: ${stop}`))
    return { ...(notes.length ? { context: notes.join('\n') } : {}), ...(stop !== undefined ? { stop } : {}) }
  }

  async userPromptSubmit(prompt: string, signal: AbortSignal): Promise<{ block?: string; context?: string }> {
    const all = await this.fire('UserPromptSubmit', null, { prompt }, signal)
    for (const o of all) {
      const why = Hooks.block(o)
      if (why !== undefined) return { block: why }
    }
    return this.texts(all)
  }
  /** Context for the first message of a conversation. */
  async sessionStart(source: 'startup' | 'resume' | 'clear' | 'compact', signal: AbortSignal): Promise<{ context?: string }> {
    return this.texts(await this.fire('SessionStart', [source], { source }, signal))
  }
  private texts(all: Outcome[]): { context?: string } {
    const plain = all.filter(o => o.code === 0 && !o.json && o.stdout).map(o => o.stdout)
    const c = [...plain, Hooks.context(all)].filter(Boolean).join('\n').slice(0, 10_000)
    return c ? { context: c } : {}
  }

  async stop(last: string, active: boolean, signal: AbortSignal): Promise<{ continue?: string }> {
    const all = await this.fire('Stop', null, { stop_hook_active: active, last_assistant_message: last }, signal)
    if (all.some(o => o.json?.continue === false)) return {}
    const why = all.map(Hooks.block).filter((x): x is string => x !== undefined)
    return why.length ? { continue: why.join('\n') } : {}
  }
}
