import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { loadConfig } from '../core/config.ts'
import { dialect } from '../permission/shell.ts'
import { secretEnvNames } from '../providers/registry.ts'

const SEARCH_KEYS = ['TAVILY_API_KEY', 'BRAVE_API_KEY', 'BRAVE_SEARCH_API_KEY', 'EXA_API_KEY']

/** Environment for child processes, without the keys that belong to this program. */
export function childEnv(extra: Record<string, string> = {}, pass: string[] = loadConfig().passEnv ?? []): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const n of [...secretEnvNames(), ...SEARCH_KEYS]) if (!pass.includes(n)) delete env[n]
  return { ...env, ...extra }
}

/** Process groups that may still have members after their command returned (`server &`). */
const lingering = new Set<number>()
const alive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}
export function killLingering(): void {
  for (const pid of lingering) {
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      // Already gone.
    }
  }
  lingering.clear()
}
process.on('exit', killLingering)

export function killTree(p: ChildProcess): void {
  if (!p.pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true })
    return
  }
  const pid = p.pid
  const send = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig)
    } catch {
      p.kill(sig)
    }
  }
  send('SIGTERM')
  setTimeout(() => alive(pid) && send('SIGKILL'), 1500).unref()
}

export interface ProcResult {
  code: number | null
  signal: NodeJS.Signals | null
  output: string
  /** stdout alone, when `split` was asked for. */
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
  truncated: boolean
}
export interface ProcOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeoutMs?: number
  stdin?: string
  /** Stop collecting after this many bytes; the head and the tail are kept. */
  maxBytes?: number
  onOutput?(tail: string): void
}

/** Runs a program in its own process group and collects its output with bounded memory. */
export function run(file: string, args: string[], o: ProcOptions): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const max = o.maxBytes ?? 1024 * 1024
    const p = spawn(file, args, { cwd: o.cwd, env: o.env ?? childEnv(), stdio: [o.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true })
    const make = () => ({ head: [] as Buffer[], headLen: 0, tail: [] as Buffer[], tailLen: 0, cut: 0 })
    const all = make()
    const so = make()
    const se = make()
    const push = (b: ReturnType<typeof make>, d: Buffer) => {
      if (b.headLen < max / 2) {
        b.head.push(d)
        b.headLen += d.length
        return
      }
      b.tail.push(d)
      b.tailLen += d.length
      while (b.tail.length > 1 && b.tailLen - b.tail[0]!.length > max / 2) {
        const x = b.tail.shift()!
        b.tailLen -= x.length
        b.cut += x.length
      }
    }
    const text = (b: ReturnType<typeof make>) => Buffer.concat(b.head).toString('utf8') + (b.cut ? `\n[… ${b.cut} bytes omitted …]\n` : '') + Buffer.concat(b.tail).toString('utf8')
    let timedOut = false
    let settled = false
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      p.stdout?.destroy()
      p.stderr?.destroy()
      if (p.pid && process.platform !== 'win32' && alive(p.pid)) lingering.add(p.pid)
      resolve({ code, signal, output: text(all), stdout: text(so), stderr: text(se), timedOut, aborted: !!o.signal?.aborted, truncated: all.cut > 0 })
    }
    const onAbort = () => killTree(p)
    const timer = setTimeout(() => {
      timedOut = true
      killTree(p)
    }, o.timeoutMs ?? 2 ** 31 - 1)
    if (o.signal?.aborted) onAbort()
    else o.signal?.addEventListener('abort', onAbort, { once: true })
    const data = (b: ReturnType<typeof make>) => (d: Buffer) => {
      push(b, d)
      push(all, d)
      o.onOutput?.(Buffer.concat((all.tail.length ? all.tail : all.head).slice(-4)).toString('utf8').slice(-2000))
    }
    p.stdout!.on('data', data(so))
    p.stderr!.on('data', data(se))
    p.on('error', e => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(e)
    })
    p.on('close', finish)
    // A background child can keep the pipes open for ever; do not wait for it.
    p.on('exit', (c, s) => setTimeout(() => finish(c, s), 250).unref())
    if (o.stdin !== undefined) {
      p.stdin!.on('error', () => {})
      p.stdin!.end(o.stdin)
    }
  })
}

let shell: { file: string; args: string[]; name: string } | undefined
/** bash where there is one (Git Bash on Windows), otherwise sh or PowerShell. */
export function findShell(): { file: string; args: string[]; name: string } {
  if (shell) return shell
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]
    const bash = roots.map(r => r && path.join(r, 'Git', 'bin', 'bash.exe')).find(f => f && existsSync(f))
    shell = bash ? { file: bash, args: ['-c'], name: 'bash' } : { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command'], name: 'PowerShell' }
  } else {
    const bash = ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash', '/opt/homebrew/bin/bash'].find(existsSync)
    shell = bash ? { file: bash, args: ['-c'], name: 'bash' } : { file: '/bin/sh', args: ['-c'], name: 'sh' }
  }
  return shell
}

// The permission check reads commands the way bash does, so it must know when another shell runs them.
if (process.platform === 'win32') dialect.posix = findShell().name === 'bash'

/** Removes escape sequences and collapses progress bars that redraw one line. */
export const plain = (s: string): string =>
  s
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[^\n]*\r(?!\n)/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
