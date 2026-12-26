import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveReal } from '../permission/paths.ts'
import { projectStateDir } from '../core/paths.ts'
import type { FileDiff } from '../core/types.ts'
import { fileDiff } from '../core/diff.ts'
import { childEnv, run } from '../tools/process.ts'

export interface Change {
  path: string
  status: 'A' | 'M' | 'D'
}
/** Installed dependencies: too big to copy, and needed for tests. */
const SHARED = new Set(['node_modules', '.venv', 'venv'])

/**
 * Works on copies of the user's working directory, uncommitted changes
 * included, without touching their index, branches or commits. Everything is
 * done with trees and unreferenced commits that git clears away later.
 */
export class Worktrees {
  private readonly root: string
  readonly dir: string
  private readonly links = new Map<string, string[]>()

  private constructor(root: string, dir: string) {
    this.root = root
    this.dir = dir
  }

  /** Returns null where git is missing, too old, or this is not a real repository. */
  static async open(root: string): Promise<Worktrees | null> {
    const base = projectStateDir(root, 'worktrees')
    const w = new Worktrees(root, path.join(base, `${process.pid}-${Date.now().toString(36)}`))
    try {
      const v = /(\d+)\.(\d+)/.exec(await w.git(root, ['--version']))
      if (!v || Number(v[1]) * 100 + Number(v[2]) < 238) return null
      const top = await w.git(root, ['rev-parse', '--show-toplevel'])
      // Resolved first: Windows may give one of the two as a short name (RUNNER~1).
      if (path.relative(resolveReal(top), resolveReal(root)) !== '') return null
      await Worktrees.sweep(w, base)
      mkdirSync(w.dir, { recursive: true, mode: 0o700 })
      return w
    } catch {
      return null
    }
  }
  /** Removes what crashed runs left behind. */
  private static async sweep(w: Worktrees, base: string): Promise<void> {
    if (!existsSync(base)) return
    for (const n of readdirSync(base)) {
      const pid = Number.parseInt(n, 10)
      try {
        process.kill(pid, 0)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ESRCH') rmSync(path.join(base, n), { recursive: true, force: true })
      }
    }
    await w.git(w.root, ['worktree', 'prune'])
  }

  private async git(cwd: string, args: string[], o: { env?: Record<string, string>; stdin?: string; ok?: number[]; raw?: boolean } = {}): Promise<string> {
    const env = childEnv({ GIT_AUTHOR_NAME: 'agent', GIT_AUTHOR_EMAIL: 'agent@localhost', GIT_COMMITTER_NAME: 'agent', GIT_COMMITTER_EMAIL: 'agent@localhost', GIT_TERMINAL_PROMPT: '0', ...o.env })
    if (!o.env?.GIT_INDEX_FILE) delete env.GIT_INDEX_FILE
    delete env.GIT_DIR
    delete env.GIT_WORK_TREE
    // No hooks and no signing: nothing here is a commit of the user.
    const r = await run('git', ['--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', '-c', 'core.quotePath=false', '-c', 'advice.addEmbeddedRepo=false', ...args], { cwd, env, timeoutMs: 300_000, maxBytes: 64 * 1024 * 1024, ...(o.stdin === undefined ? {} : { stdin: o.stdin }) })
    if (!(o.ok ?? [0]).includes(r.code ?? -1)) throw new Error(`git ${args[0]}: ${(r.stderr || r.stdout).trim().slice(0, 500) || `exit code ${r.code}`}`)
    return o.raw ? r.stdout : r.stdout.trim()
  }
  private async withIndex<T>(f: (env: Record<string, string>, file: string) => Promise<T>): Promise<T> {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'hx-index-'))
    const file = path.join(tmp, 'index')
    try {
      return await f({ GIT_INDEX_FILE: file }, file)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }

  /** The current files of a directory as a git tree, ignored files left out. */
  tree(dir: string): Promise<string> {
    return this.withIndex(async (env, file) => {
      const index = path.resolve(dir, await this.git(dir, ['rev-parse', '--git-path', 'index']))
      // The real index spares git from hashing unchanged files again.
      if (existsSync(index)) copyFileSync(index, file)
      await this.git(dir, ['add', '-A', '--', '.'], { env })
      // Taken out afterwards: naming them as exclusions fails where git sees a link as an ignored directory (Windows).
      const links = this.links.get(dir) ?? []
      if (links.length) await this.git(dir, ['update-index', '--force-remove', '-z', '--stdin'], { env, stdin: `${links.join('\0')}\0` })
      return this.git(dir, ['write-tree'], { env })
    })
  }
  async commit(tree: string, parent?: string): Promise<string> {
    const p = parent ?? (await this.git(this.root, ['rev-parse', '--verify', '-q', 'HEAD'], { ok: [0, 1] }))
    return this.git(this.root, ['commit-tree', tree, ...(p ? ['-p', p] : []), '-m', 'snapshot'])
  }
  treeOf(commit: string): Promise<string> {
    return this.git(this.root, ['rev-parse', `${commit}^{tree}`])
  }

  /** A new directory with the files of `commit`. */
  async add(name: string, commit: string): Promise<string> {
    const dir = path.join(this.dir, name)
    await this.git(this.root, ['worktree', 'add', '-q', '--detach', dir, commit])
    const ignored = (await this.git(this.root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { raw: true })).split('\0')
    const links: string[] = []
    for (const i of ignored) {
      const rel = i.replace(/\/$/, '')
      const to = path.join(dir, rel)
      if (!SHARED.has(path.posix.basename(rel)) || links.length >= 200 || existsSync(to) || !existsSync(path.dirname(to))) continue
      symlinkSync(path.join(this.root, rel), to, process.platform === 'win32' ? 'junction' : 'dir')
      links.push(rel)
    }
    this.links.set(dir, links)
    return dir
  }
  /** Makes a directory contain exactly `tree`, with `head` as what `git diff` compares to. */
  async place(dir: string, tree: string, head: string): Promise<void> {
    await this.git(dir, ['read-tree', '--reset', '-u', tree])
    await this.git(dir, ['clean', '-fdq', ...(this.links.get(dir) ?? []).flatMap(l => ['-e', `/${l}`])])
    await this.git(dir, ['update-ref', '--no-deref', 'HEAD', head])
    await this.git(dir, ['read-tree', head])
  }
  async remove(dir: string): Promise<void> {
    // The links go first, so that nothing can follow them into the user's directory.
    for (const l of this.links.get(dir) ?? []) rmSync(path.join(dir, l), { force: true, recursive: false })
    this.links.delete(dir)
    await this.git(this.root, ['worktree', 'remove', '--force', dir]).catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
  async close(): Promise<void> {
    for (const d of [...this.links.keys()]) await this.remove(d)
    rmSync(this.dir, { recursive: true, force: true })
    await this.git(this.root, ['worktree', 'prune']).catch(() => {})
  }

  async changes(from: string, to: string): Promise<Change[]> {
    const f = (await this.git(this.root, ['diff-tree', '-r', '-z', '--no-renames', '--name-status', from, to], { raw: true })).split('\0').filter(Boolean)
    const out: Change[] = []
    for (let i = 0; i + 1 < f.length; i += 2) out.push({ status: f[i] === 'A' ? 'A' : f[i] === 'D' ? 'D' : 'M', path: f[i + 1]! })
    return out
  }
  patch(from: string, to: string): Promise<string> {
    return this.git(this.root, ['diff-tree', '-r', '-p', '--binary', '--full-index', from, to], { raw: true })
  }
  /** For people: what a merge would change. */
  async diffs(from: string, to: string, max = 50): Promise<FileDiff[]> {
    const show = (tree: string, f: string) => this.git(this.root, ['show', `${tree}:${f}`], { raw: true })
    return Promise.all((await this.changes(from, to)).slice(0, max).map(async c => fileDiff(c.path, c.status === 'A' ? null : await show(from, c.path), c.status === 'D' ? null : await show(to, c.path))))
  }

  /** Three-way merge of two trees that both started from `base`. */
  async merge(base: string, ours: string, theirs: string): Promise<{ tree: string; conflicts: string[] }> {
    const [a, b] = [await this.commit(ours, base), await this.commit(theirs, base)]
    const out = (await this.git(this.root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', a, b], { ok: [0, 1], raw: true })).split('\0').filter(Boolean)
    return { tree: out[0]!.trim(), conflicts: [...new Set(out.slice(1))] }
  }

  /** Brings the user's directory from one tree to the other; files that do not differ are left alone. */
  async apply(from: string, to: string): Promise<Change[]> {
    const all = await this.changes(from, to)
    for (const c of all.filter(x => x.status === 'D')) {
      rmSync(path.join(this.root, c.path), { force: true })
      for (let d = path.dirname(c.path); d !== '.'; d = path.dirname(d))
        try {
          rmdirSync(path.join(this.root, d))
        } catch {
          break
        }
    }
    const write = all.filter(x => x.status !== 'D').map(x => x.path)
    if (write.length)
      await this.withIndex(async env => {
        await this.git(this.root, ['read-tree', to], { env })
        await this.git(this.root, ['checkout-index', '-f', '-z', '--stdin'], { env, stdin: `${write.join('\0')}\0` })
      })
    return all
  }
}
