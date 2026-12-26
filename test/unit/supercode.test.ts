import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { saveCredential, updateConfig } from '../../src/core/config.ts'
import type { AgentEvent } from '../../src/core/events.ts'
import { projectStateDir } from '../../src/core/paths.ts'
import { Runtime } from '../../src/core/runtime.ts'
import { userText } from '../../src/core/types.ts'
import type { PermissionRequest } from '../../src/permission/engine.ts'
import { checkPlan, overlaps, type Plan, type PlanTask } from '../../src/supercode/plan.ts'
import { Worktrees } from '../../src/supercode/worktree.ts'
import { type FakeProvider, type Reply, type SeenRequest, startFake } from '../helpers/fake-provider.ts'

let repo: string
let fake: FakeProvider
let events: AgentEvent[]
let asked: PermissionRequest[]
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, encoding: 'utf8' }).trim()
const put = (f: string, s: string) => {
  mkdirSync(path.dirname(path.join(repo, f)), { recursive: true })
  writeFileSync(path.join(repo, f), s)
}
const get = (f: string) => readFileSync(path.join(repo, f), 'utf8')
beforeEach(() => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'hx-super-')))
  process.env.HESPERIX_HOME = path.join(base, 'home')
  process.env.HESPERIX_RETRY_BASE_MS = '5'
  repo = path.join(base, 'repo')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  put('a.txt', 'a1\n')
  put('b.txt', 'b1\nb2\nb3\nb4\nb5\n')
  put('.gitignore', 'node_modules/\n')
  git('add', '-A')
  git('commit', '-qm', 'start')
  events = []
  asked = []
})
afterEach(() => fake?.close())

const T = (id: string, o: Partial<PlanTask> = {}): PlanTask => ({ id, kind: 'change', title: `T-${id}`, goal: `do ${id}`, files: [`${id}.txt`], acceptance: ['works'], ...o })
const plan = (tasks: PlanTask[], o: Partial<Plan> = {}): Plan => ({ goal: 'G', tasks, ...o })
const verdict = (ok: boolean, ...problems: string[]): Reply => ({ calls: [{ name: 'verdict', input: { ok, problems } }] })

interface Turn {
  role: 'main' | 'explorer' | 'worker' | 'reviewer'
  task: string
  /** How many replies this conversation has had. */
  step: number
  dir: string
  last: string
  req: SeenRequest
}
/** Plays every agent; `f` decides by role and task. */
async function start(p: Plan, f: (t: Turn) => Reply | Promise<Reply | undefined> | undefined, o: { mode?: 'default' | 'accept-edits' | 'plan' | 'bypass'; ask?: 'yes' | null; super?: boolean; config?: object } = {}): Promise<Runtime> {
  fake = await startFake(async req => {
    const ms = req.body.messages as any[]
    const first = String(ms[1].content)
    const role = (/^# Role: (\w+)/.exec(first)?.[1] ?? 'main') as Turn['role']
    const step = ms.filter(m => m.role === 'assistant').length
    const t: Turn = { role, step, task: /T-([\w-]+)/.exec(first)?.[1] ?? '', dir: /Working directory: (.*)/.exec(first)?.[1] ?? '', last: String(ms.at(-1).content), req }
    const r = await f(t)
    if (r) return r
    if (role === 'main') return ms.at(-1).role === 'tool' ? { text: 'summary' } : { calls: [{ name: 'orchestrate', input: p }] }
    if (role === 'reviewer') return ms.at(-1).role === 'tool' ? { text: 'ok' } : verdict(true)
    return { text: `report ${t.task}` }
  })
  process.env.HESPERIX_MODELS_DEV_URL = `${fake.url}/none`
  updateConfig(c => {
    c.providers.fake = { protocol: 'openai', baseURL: `${fake.url}/v1` }
    Object.assign(c, o.config)
  })
  saveCredential('fake', 'sk-fake-key-123456')
  const rt = new Runtime({ cwd: repo, ask: o.ask === null ? null : async r => (asked.push(r), { type: 'once' }), emit: e => events.push(e), mode: o.mode ?? 'accept-edits' })
  await rt.selectModel({ provider: 'fake', id: 'fake-large' })
  if (o.super !== false) rt.setSupercode(true)
  return rt
}
const go = (rt: Runtime, signal = new AbortController().signal) => rt.run(userText('build it'), signal)
const report = (): string => events.flatMap(e => (e.type === 'tool_end' && e.result.name === 'orchestrate' ? [e.result.text] : [])).join('\n')
const write = (f: string, content: string): Reply => ({ calls: [{ name: 'write', input: { path: f, content } }] })
/** A worker that writes its file once and reports. */
const worker = (t: Turn): Reply | undefined => (t.role === 'worker' && t.step === 0 ? { calls: [{ name: 'read', input: { path: `${t.task}.txt` } }] } : t.role === 'worker' && t.step === 1 ? write(`${t.task}.txt`, `new ${t.task}\n`) : undefined)
const clean = () => {
  expect(git('worktree', 'list').split('\n')).toHaveLength(1)
  expect(existsSync(projectStateDir(repo, 'worktrees')) ? readdirSync(projectStateDir(repo, 'worktrees')) : []).toEqual([])
}

describe('orchestration', () => {
  it('bypass needs no separate plan, merge or final check confirmation', async () => {
    const rt = await start(plan([T('a')], { checks: ['grep -q new a.txt'] }), worker, { mode: 'bypass' })
    await go(rt)
    expect(asked).toEqual([])
    expect(readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('new a\n')
  })
  it('explores, changes in parallel, reviews, merges and checks, without touching index or commits', async () => {
    put('dirty.txt', 'mine\n')
    git('add', 'dirty.txt')
    put('a.txt', 'a1 edited by the user\n')
    let together = 0
    let peak = 0
    const seenA: string[] = []
    const bothStarted = Promise.withResolvers<void>()
    const rt = await start(plan([T('look', { kind: 'explore', files: [] }), T('a', { depends_on: ['look'] }), T('b', { depends_on: ['look'] })], { checks: ['test -f a.txt && grep -q new b.txt'] }), async t => {
      if (t.role === 'worker' && t.step === 0) {
        together++
        peak = Math.max(peak, together)
        // Neither worker may write until both have observed the unmerged checkout.
        if (together === 2) bothStarted.resolve()
        await bothStarted.promise
        together--
        seenA.push(readFileSync(path.join(t.dir, 'a.txt'), 'utf8'), readFileSync(path.join(t.dir, 'dirty.txt'), 'utf8'))
        expect(t.dir.startsWith(repo)).toBe(false)
        // Nothing reaches the user's files before the review.
        expect(get('b.txt')).toContain('b1')
        expect(String(t.req.body.messages[1].content)).toContain('report look')
      }
      return worker(t)
    })
    const before = [git('rev-parse', 'HEAD'), git('diff', '--cached', '--name-only')]
    expect((await go(rt)).text).toBe('summary')
    expect([get('a.txt'), get('b.txt'), get('dirty.txt')]).toEqual(['new a\n', 'new b\n', 'mine\n'])
    expect(peak).toBe(2)
    expect(seenA).toContain('a1 edited by the user\n')
    expect([git('rev-parse', 'HEAD'), git('diff', '--cached', '--name-only')]).toEqual(before)
    expect(report()).toMatch(/3 of 3 tasks finished, 5 agents[\s\S]*a: T-a — finished, reviewed\nChanged: a.txt[\s\S]*passed/)
    expect(asked.map(a => a.tool)).toEqual(['orchestrate', 'bash'])
    expect(asked[0]!.detail).toMatch(/look[\s\S]*至少 5 个|At least 5/)
    expect(rt.tasks.list.map(t => [t.phase, t.status])).toEqual(expect.arrayContaining([['explore', 'done'], ['work', 'done'], ['review', 'done']]))
    clean()
  })

  it('gives all agents the same beginning of the request', async () => {
    const rt = await start(plan([T('look', { kind: 'explore' }), T('a'), T('b')]), worker)
    await go(rt)
    const team = fake.requests.filter(r => String(r.body.messages[1].content).startsWith('# Role'))
    expect(team.length).toBeGreaterThan(5)
    expect(new Set(team.map(r => JSON.stringify([r.body.messages[0], r.body.tools]))).size).toBe(1)
  })

  it('refuses a plan when the mode is off, and never changes the tool list', async () => {
    const rt = await start(plan([T('a')]), () => undefined, { super: false })
    await go(rt)
    expect(report()).toContain('only available while the user has supercode')
    rt.setSupercode(true)
    await go(rt)
    expect(report()).toContain('1 of 1')
    const main = fake.requests.filter(r => !String(r.body.messages[1].content).startsWith('# Role'))
    expect(new Set(main.map(r => JSON.stringify([r.body.tools, r.body.messages[0]]))).size).toBe(1)
    expect(JSON.stringify(main.at(-1)!.body.messages)).toContain('switched on supercode')
  })

  it('returns work at most twice, then keeps it as a patch and skips what depends on it', async () => {
    const rt = await start(plan([T('a'), T('b', { depends_on: ['a'] })]), t => {
      if (t.role === 'reviewer' && t.step === 0) return verdict(false, 'a.txt:1 is wrong')
      return worker(t)
    })
    await go(rt)
    expect(get('a.txt')).toBe('a1\n')
    expect(report()).toMatch(/0 of 2 tasks finished, 4 agents[\s\S]*NOT finished[\s\S]*Open: a\.txt:1 is wrong[\s\S]*patch in (\S+)[\s\S]*b: T-b — not started/)
    const patch = readFileSync(/patch in (\S+)/.exec(report())![1]!, 'utf8')
    expect(patch).toContain('+new a')
    const w = fake.requests.filter(r => String(r.body.messages[1].content).startsWith('# Role: worker')).at(-1)!
    expect(JSON.stringify(w.body.messages).match(/A reviewer examined/g)).toHaveLength(2)
    clean()
  })

  it('accepts work after one round of rework', async () => {
    let reviews = 0
    const rt = await start(plan([T('a')]), t => {
      if (t.role === 'reviewer' && t.step === 0) return ++reviews === 1 ? verdict(false, 'needs more') : verdict(true)
      if (t.role === 'worker' && t.last.includes('A reviewer examined')) return write('a.txt', 'better\n')
      return worker(t)
    })
    await go(rt)
    expect(get('a.txt')).toBe('better\n')
    expect(report()).toContain('after 1 rounds of rework')
  })

  it('reviewers cannot change files, and leftovers of their tests are not merged', async () => {
    const rt = await start(plan([T('a')]), t => {
      if (t.role === 'reviewer' && t.step === 0) return { calls: [{ name: 'write', input: { path: 'evil.txt', content: 'x' } }, { name: 'bash', input: { command: 'echo junk > junk.txt; echo tampered > a.txt' } }] }
      if (t.role === 'reviewer' && t.step === 1) {
        expect(JSON.stringify(t.req.body.messages)).toContain('Your role does not change files')
        return verdict(true)
      }
      return worker(t)
    })
    await go(rt)
    expect([get('a.txt'), existsSync(path.join(repo, 'junk.txt')), existsSync(path.join(repo, 'evil.txt'))]).toEqual(['new a\n', false, false])
  })

  it('has conflicts resolved by the worker and reviewed again', async () => {
    // The user edits the same line while the agent works.
    const rt = await start(plan([T('b')]), t => {
      if (t.role === 'worker' && t.step === 0) return { calls: [{ name: 'edit', input: { path: 'b.txt', old: 'b3', new: 'agent' } }] }
      if (t.role === 'worker' && t.step === 1) put('b.txt', 'b1\nb2\nuser\nb4\nb5\n')
      if (t.role === 'worker' && t.last.includes('have conflicts')) {
        expect(readFileSync(path.join(t.dir, 'b.txt'), 'utf8')).toMatch(/<{7}[\s\S]*user[\s\S]*={7}[\s\S]*agent/)
        return { calls: [{ name: 'bash', input: { command: `printf 'b1\\nb2\\nuser+agent\\nb4\\nb5\\n' > b.txt` } }] }
      }
      return undefined
    })
    await go(rt)
    expect(get('b.txt')).toBe('b1\nb2\nuser+agent\nb4\nb5\n')
    expect(report()).toContain('1 of 1')
    clean()
  })
  it('reports a conflict nobody resolves and leaves the file as the user has it', async () => {
    const rt = await start(plan([T('b')]), t => {
      if (t.role === 'worker' && t.step === 0) return { calls: [{ name: 'edit', input: { path: 'b.txt', old: 'b3', new: 'agent' } }] }
      if (t.role === 'worker' && t.step === 1) put('b.txt', 'b1\nb2\nuser\nb4\nb5\n')
      if (t.role === 'reviewer' && t.step === 0 && t.req.body.messages.length && readFileSync(path.join(t.dir, 'b.txt'), 'utf8').includes('<<<<')) return verdict(false, 'markers left')
      return undefined
    })
    await go(rt)
    expect(get('b.txt')).toBe('b1\nb2\nuser\nb4\nb5\n')
    expect(report()).toMatch(/NOT finished[\s\S]*markers left/)
  })
  it('merges edits of different places in one file made by two tasks', async () => {
    let peak = 0
    let now = 0
    const rt = await start(plan([T('one', { files: ['b.txt'] }), T('two', { files: ['b.txt'] })]), async t => {
      if (t.role !== 'worker') return undefined
      if (t.step === 0) {
        peak = Math.max(peak, ++now)
        await new Promise(r => setTimeout(r, 30))
        now--
        return { calls: [{ name: 'edit', input: { path: 'b.txt', old: t.task === 'one' ? 'b1' : 'b5', new: t.task } }] }
      }
      return undefined
    })
    await go(rt)
    expect(get('b.txt')).toBe('one\nb2\nb3\nb4\ntwo\n')
    expect(peak).toBe(1)
  })

  it('fixes a failing check, but not one that failed before', async () => {
    const rt = await start(plan([T('a')], { checks: ['grep -q good a.txt', 'test -f never.txt'] }), t => {
      if (t.role === 'worker' && String(t.req.body.messages[1].content).includes('this command fails')) return t.step === 0 ? { calls: [{ name: 'read', input: { path: 'a.txt' } }] } : t.step === 1 ? write('a.txt', 'good\n') : { text: 'fixed' }
      return worker(t)
    })
    put('a.txt', 'good\n')
    await go(rt)
    expect(get('a.txt')).toBe('good\n')
    expect(report()).toContain('grep -q good a.txt: passed')
    expect(report()).toContain('failed before this run as well')
  })

  it('stops at the limits and says so', async () => {
    const many = plan([T('a'), T('b')])
    expect(checkPlan(many, { agents: [], maxAgents: 3 })[0]).toContain('at least 4')
    const rt = await start(many, t => (t.role === 'reviewer' && t.step === 0 ? verdict(false, 'no') : worker(t)), { config: { supercode: { maxAgents: 4, concurrency: 1 } } })
    await go(rt)
    expect(report()).toContain('ended early: The limit of 4 agents')
    const rt2 = await start(many, worker, { config: { supercode: { tokenBudget: 200, concurrency: 1 } } })
    await go(rt2)
    expect(report()).toContain('The token budget of 200 is used up')
    clean()
  })

  it('obeys the permission mode', async () => {
    const p = plan([T('a')])
    let rt = await start(p, worker, { mode: 'plan' })
    await go(rt)
    expect(report()).toContain('Plan mode')
    events = []
    rt = await start(p, worker, { mode: 'default', ask: null })
    await go(rt)
    expect(report()).toContain('--permission-mode accept-edits')
    events = []
    asked = []
    rt = await start(p, worker, { ask: null })
    await go(rt)
    expect(events.some(e => e.type === 'notice' && e.text.includes('T-a'))).toBe(true)
    expect(get('a.txt')).toBe('new a\n')
    put('a.txt', 'a1\n')
    events = []
    rt = await start(p, worker, { mode: 'default' })
    await go(rt)
    // One question for the plan, one with the finished change.
    expect(asked.map(a => a.tool)).toEqual(['orchestrate', 'merge'])
    expect(asked[1]!.diffs![0]!.path).toBe('a.txt')
    expect(get('a.txt')).toBe('new a\n')
    rt.permissions.addRules({ deny: ['Edit(/a.txt)'] }, 'test', repo)
    events = []
    await go(rt)
    expect(report()).toContain('Not permitted')
  })

  it('can be interrupted, and cleans up', async () => {
    const ac = new AbortController()
    const rt = await start(plan([T('a')]), async t => {
      if (t.role === 'worker' && t.step === 1) {
        setTimeout(() => ac.abort(), 20)
        await new Promise(r => setTimeout(r, 200))
      }
      return worker(t)
    })
    expect((await go(rt, ac.signal)).reason).toBe('aborted')
    expect(get('a.txt')).toBe('a1\n')
    clean()
  })

  it('works one change at a time outside git', async () => {
    rmSync(path.join(repo, '.git'), { recursive: true })
    let now = 0
    let peak = 0
    const rt = await start(plan([T('a'), T('b')]), async t => {
      if (t.role === 'worker') {
        peak = Math.max(peak, ++now)
        await new Promise(r => setTimeout(r, 20))
        now--
      }
      return worker(t)
    })
    await go(rt)
    expect([get('a.txt'), get('b.txt'), peak]).toEqual(['new a\n', 'new b\n', 1])
    expect(asked[0]!.detail).toMatch(/逐个执行|one changing task at a time/)
  })
})

describe('plans', () => {
  it('names every problem', () => {
    const bad = plan([T('a', { depends_on: ['zz'] }), T('a', { files: ['../x', '/etc/passwd'] }), T('c', { files: [], acceptance: [] }), T('d', { agent: 'nobody' })])
    expect(checkPlan(bad, { agents: ['x'], maxAgents: 40 }).join('\n')).toMatch(/used twice[\s\S]*"zz"[\s\S]*\.\.\/x[\s\S]*\/etc\/passwd[\s\S]*names none[\s\S]*acceptance[\s\S]*nobody/)
    expect(checkPlan(plan([T('a', { depends_on: ['b'] }), T('b', { depends_on: ['a'] })]), { agents: [], maxAgents: 40 })[0]).toContain('circle')
  })
  it('recognises tasks that could meet', () => {
    const o = (a: string, b: string) => overlaps(T('x', { files: [a] }), T('y', { files: [b] }))
    expect([o('src/a.ts', 'src/a.ts'), o('src', 'src/b/c.ts'), o('./src/', 'src/x'), o('src/**/*.ts', 'src/q'), o('src/a', 'src/ab'), o('lib/a.ts', 'src/a.ts')]).toEqual([true, true, true, true, false, false])
  })
})

describe('worktrees', () => {
  it('copies with links to installed packages and applies every kind of change', async () => {
    put('node_modules/p/index.js', '1')
    put('gone/deep/x.txt', 'x')
    put('run.sh', '#!/bin/sh\n')
    // Windows has no executable bit.
    const modes = process.platform !== 'win32'
    const w = (await Worktrees.open(repo))!
    const base = await w.tree(repo)
    const commit = await w.commit(base)
    const dir = await w.add('t', commit)
    expect(readFileSync(path.join(dir, 'node_modules/p/index.js'), 'utf8')).toBe('1')
    rmSync(path.join(dir, 'gone'), { recursive: true })
    writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 255, 1, 2]))
    writeFileSync(path.join(dir, 'ünï 名.txt'), 'u')
    execFileSync('chmod', ['+x', path.join(dir, 'run.sh')])
    const tree = await w.tree(dir)
    expect((await w.changes(base, tree)).map(c => `${c.status} ${c.path}`)).toEqual(['A bin.dat', 'D gone/deep/x.txt', ...(modes ? ['M run.sh'] : []), 'A ünï 名.txt'])
    put('b.txt', 'changed meanwhile\n')
    const ours = await w.tree(repo)
    const m = await w.merge(commit, ours, tree)
    expect(m.conflicts).toEqual([])
    await w.apply(ours, m.tree)
    expect([...readFileSync(path.join(repo, 'bin.dat'))]).toEqual([0, 255, 1, 2])
    expect([existsSync(path.join(repo, 'gone')), get('b.txt'), get('ünï 名.txt'), !modes || !!(statSync(path.join(repo, 'run.sh')).mode & 0o100)]).toEqual([false, 'changed meanwhile\n', 'u', true])
    await w.close()
    // Removing the copy must not follow the link.
    expect(get('node_modules/p/index.js')).toBe('1')
    clean()
  })
  it('works before the first commit and from a dirty index', async () => {
    rmSync(path.join(repo, '.git'), { recursive: true })
    execFileSync('git', ['init', '-q', repo])
    const w = (await Worktrees.open(repo))!
    const dir = await w.add('t', await w.commit(await w.tree(repo)))
    expect(existsSync(path.join(dir, 'a.txt'))).toBe(true)
    await w.close()
  })
})
