import path from 'node:path'
import { L } from '../core/i18n.ts'
import { projectStateDir, readJson, userDir, writeJson } from '../core/paths.ts'
import type { FileDiff } from '../core/types.ts'
import { existsSync } from 'node:fs'
import { expandPath, insideWorkspace, isProtected } from './paths.ts'
import { type Access, commandCovered, parseRule, type Rule, type RuleKind, ruleMatches } from './rules.ts'
import { isReadOnlyCommand, pathWords, splitShell, unwrap, words } from './shell.ts'

export type PermissionMode = 'plan' | 'default' | 'accept-edits' | 'bypass'
export const MODES: PermissionMode[] = ['default', 'accept-edits', 'plan', 'bypass']

export interface PermissionRequest {
  /** The tool call this is about. */
  id?: string
  tool: string
  title: string
  access: Access
  /** Full command or text the person must see before deciding. */
  detail?: string
  diffs?: FileDiff[]
  reason?: string
  /** Rule stored by "always allow in this project"; absent when that is not offered. */
  always?: { rule: string; label: string }
  /** Name of the sub-agent asking, if any. */
  agent?: string
}
export type PermissionAnswer = { type: 'once' } | { type: 'always' } | { type: 'deny'; reason?: string }
export type AskPermission = (req: PermissionRequest, signal: AbortSignal) => Promise<PermissionAnswer>

export type Decision = { type: 'allow' } | { type: 'deny'; reason: string } | { type: 'ask'; reason?: string; /** Set by a rule or a safeguard: a hook may not answer it. */ firm?: boolean }

const PROGRAM_RUNNERS = /^(sudo|su|doas|rm|rmdir|dd|mkfs|chmod|chown|curl|wget|ssh|scp|bash|sh|zsh|fish|pwsh|powershell|python\d*|node|deno|bun|ruby|perl|php|npx|pnpx|bunx|uvx|xargs|find|env|eval|docker|kubectl|osascript|awk|sed|tee|make)$/

/** The narrowest rule that still spares the person from the same question again. */
export function suggestRule(a: Access): { rule: string; label: string } | undefined {
  if (a.kind === 'command') {
    const { segments, opaque } = splitShell(a.command)
    if (opaque || segments.length !== 1) return undefined
    const cmd = unwrap(segments[0]!, true)
    const w = words(cmd)
    // Publishing work is confirmed every time.
    if (!w[0] || (w[0] === 'git' && w.includes('push'))) return undefined
    const sub = w[1] && /^[a-z][\w:-]*$/i.test(w[1]) ? w[1] : undefined
    const exact = PROGRAM_RUNNERS.test(w[0]) || !sub || (w[0] === 'git' && /^(push|reset|clean|checkout|rebase|config|filter-branch)$/.test(sub))
    const isRun = sub === 'run' && w[2]
    const rule = exact ? cmd : isRun ? `${w[0]} run ${w[2]} *` : `${w[0]} ${sub} *`
    return /[()]/.test(rule) ? undefined : { rule: `Bash(${rule})`, label: rule }
  }
  if (a.kind === 'write') return { rule: 'Edit(/**)', label: L('修改本项目内的文件', 'edit files in this project') }
  if (a.kind === 'read' && a.paths.length === 1) return { rule: `Read(/${a.paths[0]!.split(path.sep).join('/').replace(/^\/?/, '/')})`, label: a.paths[0]! }
  if (a.kind === 'fetch') {
    const host = new URL(a.url).hostname
    return { rule: `WebFetch(domain:${host})`, label: host }
  }
  if (a.kind === 'tool' && a.name.startsWith('mcp__')) return { rule: a.name, label: a.name }
  return undefined
}

export class PermissionEngine {
  private own: PermissionMode
  private readonly parent: PermissionEngine | undefined
  readonly root: string
  readonly cwd: string
  private stored: Rule[] = []
  /** Directories outside the workspace that may be read freely, e.g. installed skills. */
  readonly readRoots: string[] = []
  readonly ignored: { source: string; text: string }[] = []

  constructor(o: { root: string; cwd: string; mode?: PermissionMode; parent?: PermissionEngine }) {
    this.root = o.root
    this.cwd = o.cwd
    this.own = o.mode ?? 'default'
    this.parent = o.parent
    if (o.parent) {
      this.readRoots = o.parent.readRoots
      return
    }
    const saved = readJson<{ allow?: string[] }>(this.stateFile())
    this.addRules({ allow: saved?.allow ?? [] }, 'saved', this.root)
  }

  /**
   * The same rules for a separate copy of the workspace. Edits inside the copy
   * need no question: nothing reaches the user's files before it is merged.
   */
  at(root: string, cwd: string): PermissionEngine {
    return new PermissionEngine({ root, cwd, parent: this })
  }
  get mode(): PermissionMode {
    return this.parent ? (this.parent.mode === 'plan' || this.parent.mode === 'bypass' ? this.parent.mode : 'accept-edits') : this.own
  }
  set mode(m: PermissionMode) {
    this.own = m
  }
  private get rules(): readonly Rule[] {
    if (!this.parent) return this.stored
    const from = this.parent.root
    return this.parent.rules.flatMap(r => {
      if (r.base !== from) return [r]
      const moved = { ...r, base: this.root }
      return r.kind === 'allow' ? [moved] : [moved, r]
    })
  }

  private stateFile(): string {
    return projectStateDir(this.root, 'permissions.json')
  }

  get allRules(): readonly Rule[] {
    return this.rules
  }

  addRules(set: { allow?: string[]; ask?: string[]; deny?: string[] }, source: string, base: string): void {
    for (const kind of ['deny', 'ask', 'allow'] as RuleKind[])
      for (const text of set[kind] ?? []) {
        const r = typeof text === 'string' ? parseRule(text, kind, source, base) : { ignored: JSON.stringify(text) }
        if ('rule' in r) this.stored.push(r.rule)
        else this.ignored.push({ source, text: `${kind} ${r.ignored}` })
      }
  }

  /** Remembers a rule for this project, outside the repository. */
  remember(rule: string): void {
    if (this.parent) return this.parent.remember(rule)
    const saved = readJson<{ allow?: string[] }>(this.stateFile()) ?? {}
    const allow = [...new Set([...(saved.allow ?? []), rule])]
    writeJson(this.stateFile(), { allow })
    this.addRules({ allow: [rule] }, 'saved', this.root)
  }

  private readable = (p: string): boolean => {
    const abs = expandPath(p, this.cwd)
    return insideWorkspace(this.root, abs) || this.readRoots.some(r => insideWorkspace(r, abs))
  }

  /**
   * `extraAllow` holds rules granted for one call only, e.g. by a trusted skill.
   * `mode` lets a caller be stricter than the session (read-only sub-agents).
   */
  check(a: Access, o: { extraAllow?: Rule[]; mode?: PermissionMode } = {}): Decision {
    const { extraAllow = [], mode = this.mode } = o
    if (a.kind === 'none') return { type: 'allow' }
    const match = (kind: RuleKind, extra: Rule[] = []) => [...this.rules, ...extra].filter(r => r.kind === kind && ruleMatches(r, a, this.cwd))
    if (a.kind === 'write') {
      const outside = a.paths.find(p => !insideWorkspace(this.root, p))
      if (outside) return { type: 'deny', reason: L(`路径在工作区之外：${outside}`, `Path is outside the workspace: ${outside}`) }
    }
    const secret = a.kind === 'read' ? a.paths : a.kind === 'command' ? pathWords(a.command).map(p => expandPath(p, this.cwd)) : []
    if (secret.some(p => insideWorkspace(userDir('credentials.json'), p) || insideWorkspace(userDir('chatgpt'), p))) return { type: 'deny', reason: L('不能读取保存 key 的文件', 'The file that stores keys cannot be read') }
    if (mode === 'bypass') return { type: 'allow' }
    const denied = match('deny')[0] ?? this.commandTouches('deny', a)
    if (denied) return { type: 'deny', reason: L(`被规则禁止：${denied.text}（${denied.source}）`, `Blocked by rule ${denied.text} (${denied.source})`) }
    const readOnly = a.kind === 'command' && (a.readOnly ?? isReadOnlyCommand(a.command, this.readable))
    if (mode === 'plan') {
      if (a.kind === 'write') return { type: 'deny', reason: L('计划模式下不能修改文件。先给出方案，由用户切换模式后再执行。', 'Plan mode does not allow file changes. Present the plan; the user will switch modes to carry it out.') }
      if (a.kind === 'command' && !readOnly) return { type: 'deny', reason: L('计划模式下只能运行只读命令。', 'Plan mode only allows read-only commands.') }
    }
    const ask = match('ask')[0] ?? this.commandTouches('ask', a)
    if (ask) return { type: 'ask', firm: true, reason: L(`规则要求确认：${ask.text}`, `Rule asks for confirmation: ${ask.text}`) }
    // A skill is text to read; whatever it leads to is checked on its own.
    if (a.kind === 'search' || a.kind === 'agent' || readOnly || (a.kind === 'tool' && a.name.startsWith('skill:'))) return { type: 'allow' }
    // Servers may describe their tools as harmless, but nobody has checked that.
    if (mode === 'plan' && a.kind === 'tool') return { type: 'ask', firm: true, reason: L('计划模式下，外部工具每次都要确认', 'In plan mode, external tools are confirmed every time') }
    if (a.kind === 'read') {
      if (a.paths.every(this.readable) || match('allow', extraAllow).length) return { type: 'allow' }
      return { type: 'ask', reason: L('要读取的位置在工作区之外', 'This location is outside the workspace') }
    }
    if (a.kind === 'write') {
      const prot = a.paths.find(p => isProtected(this.root, p))
      if (prot) return { type: 'ask', firm: true, reason: L('这个文件会影响以后自动运行的内容，每次都要确认', 'This file controls what runs automatically, so it is confirmed every time') }
      if (a.confirm) return { type: 'ask', firm: true }
      if (mode === 'accept-edits') return { type: 'allow' }
    }
    if (a.kind === 'command') {
      const allows = [...this.rules, ...extraAllow].filter(r => r.kind === 'allow')
      return commandCovered(allows, a.command) ? { type: 'allow' } : { type: 'ask' }
    }
    return match('allow', extraAllow).length ? { type: 'allow' } : { type: 'ask' }
  }
  /** File rules also cover shell commands that name such a file. */
  private commandTouches(kind: 'deny' | 'ask', a: Access): Rule | undefined {
    if (a.kind !== 'command') return undefined
    const rules = this.rules.filter(r => r.kind === kind && r.spec !== null && (r.tool === 'read' || r.tool === 'edit'))
    if (!rules.length) return undefined
    const paths = pathWords(a.command).map(p => expandPath(p, this.cwd)).filter(p => existsSync(p))
    return rules.find(r => paths.some(p => ruleMatches(r, { kind: r.tool === 'read' ? 'read' : 'write', paths: [p] }, this.cwd)))
  }
}
