import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import type { ModelRef } from './config.ts'
import { projectStateDir } from './paths.ts'
import { type Message, textOf, type ToolResultBlock, toolCalls } from './types.ts'

type Entry =
  | { t: 'meta'; v: 1; id: string; cwd: string; at: number }
  | { t: 'msg'; m: Message; at: number }
  /** The conversation the model sees starts over with these messages. */
  | { t: 'compact'; messages: Message[]; at: number }
  | { t: 'set'; model?: ModelRef; effort?: string | null }
  | { t: 'prune'; texts: Record<string, string> }
  | { t: 'prefix'; hash: string }
  | { t: 'turn'; ms: number }

export interface LoadedSession {
  id: string
  file: string
  /** What the model sees. */
  messages: Message[]
  /** Everything that happened, for the screen. */
  history: { message?: Message; compacted?: boolean; turnMs?: number }[]
  model?: ModelRef
  effort?: string | null
  /** Fingerprint of the system prompt and tools of the last request. */
  prefix?: string
  /** Last model response, excluding local user and tool activity. */
  lastAssistantAt?: number
}
export interface SessionInfo {
  id: string
  file: string
  title: string
  updated: number
}

const dir = (root: string): string => projectStateDir(root, 'sessions')

/** Append-only JSONL file, created with the first message. */
export class SessionStore {
  readonly id: string
  readonly file: string
  private readonly cwd: string
  private started: boolean
  constructor(root: string, cwd: string, existing?: { id: string; file: string }) {
    this.cwd = cwd
    this.id = existing?.id ?? randomUUID()
    this.file = existing?.file ?? path.join(dir(root), `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}_${this.id}.jsonl`)
    this.started = !!existing
  }
  private write(e: Entry): void {
    if (!this.started) {
      if (e.t !== 'msg') return
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      appendFileSync(this.file, `${JSON.stringify({ t: 'meta', v: 1, id: this.id, cwd: this.cwd, at: Date.now() } satisfies Entry)}\n`, { mode: 0o600 })
      this.started = true
    }
    appendFileSync(this.file, `${JSON.stringify(e)}\n`)
  }
  message(m: Message): void {
    this.write({ t: 'msg', m, at: Date.now() })
  }
  compact(messages: Message[]): void {
    this.write({ t: 'compact', messages, at: Date.now() })
  }
  set(v: { model?: ModelRef; effort?: string | null }): void {
    this.write({ t: 'set', ...v })
  }
  /** Old tool results that were replaced by a note. */
  prune(texts: Record<string, string>): void {
    this.write({ t: 'prune', texts })
  }
  prefix(hash: string): void {
    this.write({ t: 'prefix', hash })
  }
  turn(ms: number): void {
    this.write({ t: 'turn', ms })
  }
}

/** Replaces the text of tool results. The old messages are left alone: the screen still shows them. */
export const replaceResults = (messages: Message[], texts: Record<string, string>): Message[] =>
  messages.map(m =>
    m.blocks.some(b => b.type === 'tool_result' && texts[b.id] !== undefined)
      ? ({ ...m, blocks: m.blocks.map(b => (b.type === 'tool_result' && texts[b.id] !== undefined ? { type: b.type, id: b.id, name: b.name, text: texts[b.id]!, ...(b.isError ? { isError: true } : {}) } : b)) } as Message)
      : m,
  )

/** Makes a history valid again: every tool call needs exactly one result right after it. */
export function repairHistory(messages: Message[]): Message[] {
  const out: Message[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!
    if (m.role === 'user') {
      const known = new Set(out.at(-1)?.role === 'assistant' ? toolCalls(out.at(-1)!).map(c => c.id) : [])
      const blocks = m.blocks.filter(b => b.type !== 'tool_result' || known.has(b.id))
      if (blocks.length) out.push(blocks.length === m.blocks.length ? m : { ...m, blocks })
      continue
    }
    out.push(m)
    const calls = toolCalls(m)
    if (!calls.length) continue
    const next = messages[i + 1]
    const ids = new Set(calls.map(c => c.id))
    const results = next?.role === 'user' ? next.blocks.filter(b => b.type === 'tool_result' && ids.has(b.id)) : []
    const have = new Set(results.map(b => (b as ToolResultBlock).id))
    const missing = calls.filter(c => !have.has(c.id)).map(c => ({ type: 'tool_result' as const, id: c.id, name: c.name, text: 'The program ended before this call finished; its effect is unknown.', isError: true }))
    if (!missing.length) continue
    if (next?.role === 'user' && have.size) {
      out.push({ ...next, blocks: [...results, ...missing, ...next.blocks.filter(b => b.type !== 'tool_result')] })
      i++
    } else out.push({ role: 'user', blocks: missing, origin: 'reminder' })
  }
  return out
}

export function loadSession(file: string): LoadedSession {
  const s: LoadedSession = { id: '', file, messages: [], history: [] }
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue
    let e: Entry
    try {
      e = JSON.parse(line)
    } catch {
      // A crash can leave half a line at the end.
      continue
    }
    if (e.t === 'meta') s.id = e.id
    else if (e.t === 'msg') {
      if (e.m.role === 'assistant') s.lastAssistantAt = e.at
      s.messages.push(e.m)
      s.history.push({ message: e.m })
    } else if (e.t === 'compact') {
      s.lastAssistantAt = undefined
      s.messages = [...e.messages]
      s.history.push({ compacted: true })
    } else if (e.t === 'prune') s.messages = replaceResults(s.messages, e.texts)
    else if (e.t === 'prefix') s.prefix = e.hash
    else if (e.t === 'turn') s.history.push({ turnMs: e.ms })
    else if (e.t === 'set') {
      if (e.model) s.model = e.model
      if (e.effort !== undefined) s.effort = e.effort
    }
  }
  s.messages = repairHistory(s.messages)
  return s
}

function firstText(file: string): string {
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.alloc(64 * 1024)
    const n = readSync(fd, buf, 0, buf.length, 0)
    for (const l of buf.toString('utf8', 0, n).split('\n')) {
      try {
        const e = JSON.parse(l) as Entry
        if (e.t === 'msg' && e.m.role === 'user') return (e.m.label ?? textOf(e.m)).replace(/\s+/g, ' ').trim().slice(0, 200)
      } catch {
        // The first message is longer than the buffer.
        const m = /"type":"text","text":"((?:[^"\\]|\\.){1,200})/.exec(l)
        if (m) return m[1]!.replace(/\\n/g, ' ')
      }
    }
    return ''
  } finally {
    closeSync(fd)
  }
}

/** Sessions of this project, newest first. */
export function listSessions(root: string, limit = 100): SessionInfo[] {
  const d = dir(root)
  if (!existsSync(d)) return []
  return readdirSync(d)
    .filter(f => f.endsWith('.jsonl'))
    .map(f => ({ file: path.join(d, f), id: /_([\w-]+)\.jsonl$/.exec(f)?.[1] ?? f, updated: statSync(path.join(d, f)).mtimeMs }))
    .sort((a, b) => b.updated - a.updated)
    .slice(0, limit)
    .map(s => ({ ...s, title: firstText(s.file) || '…' }))
}
