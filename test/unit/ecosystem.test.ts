import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { doctorText } from '../../src/compat/doctor.ts'
import { fillArguments, fillCommands, splitArgs } from '../../src/compat/template.ts'
import { names, toForeign } from '../../src/compat/tool-names.ts'
import { saveCredential, updateConfig } from '../../src/core/config.ts'
import type { AgentEvent } from '../../src/core/events.ts'
import { type PrepareOptions, Runtime, type RuntimeOptions, type TrustItem } from '../../src/core/runtime.ts'
import { userText } from '../../src/core/types.ts'
import { ecoRepo, put } from '../helpers/eco-repo.ts'
import { type FakeProvider, type Script, startFake } from '../helpers/fake-provider.ts'

let repo: string
let home: string
let fake: FakeProvider | undefined
let rt: Runtime | undefined
let events: AgentEvent[]
beforeEach(() => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'hx-eco-')))
  home = process.env.HESPERIX_HOME = path.join(base, 'home')
  process.env.HESPERIX_NO_KEYRING = '1'
  process.env.HESPERIX_RETRY_BASE_MS = '5'
  repo = path.join(base, 'repo')
  mkdirSync(home)
  execFileSync('git', ['init', '-q', repo])
  events = []
})
afterEach(async () => {
  await rt?.close()
  await fake?.close()
  rt = undefined
  fake = undefined
})
async function open(script: Script = [], o: PrepareOptions = {}, r: Partial<RuntimeOptions> = {}): Promise<Runtime> {
  await rt?.close()
  await fake?.close()
  fake = await startFake(script)
  process.env.HESPERIX_MODELS_DEV_URL = `${fake.url}/none`
  const { url } = fake
  updateConfig(c => void (c.providers.fake = { protocol: 'openai', baseURL: `${url}/v1` }))
  saveCredential('fake', 'sk-fake-key-123456')
  rt = new Runtime({ cwd: repo, ask: null, emit: e => events.push(e), ...r })
  await rt.prepare(o)
  await rt.selectModel({ provider: 'fake', id: 'fake-large' })
  return rt
}
const yes = (seen: TrustItem[] = []): PrepareOptions => ({ confirm: { trust: async () => true, item: async i => (seen.push(i), true) } })
const go = (x: Runtime, t: string) => x.run(userText(t), new AbortController().signal)
const sent = (i: number) => fake!.requests[i]!.body
const toolNames = (i: number): string[] => sent(i).tools.map((t: any) => t.function.name)
const ran = () => (existsSync(path.join(repo, 'ran.log')) ? readFileSync(path.join(repo, 'ran.log'), 'utf8').trim().split('\n') : [])

describe('sample project of several agents', () => {
  beforeEach(() => ecoRepo(repo, home))

  it('loads everything with the right precedence', async () => {
    const x = await open([], yes(), { cwd: path.join(repo, 'pkg') })
    const eco = x.eco!
    expect(eco.instructions.map(i => path.relative(path.dirname(repo), i.file).split(path.sep).join('/'))).toEqual(['home/.claude/CLAUDE.md', 'repo/AGENTS.md', 'repo/CLAUDE.md', 'repo/pkg/AGENTS.md'])
    expect(eco.instructions[1]!.text).toContain('Use tabs.')
    expect([...eco.skills.values()].map(s => [s.name, s.description, s.auto])).toEqual([['deploy', 'Deploys the app (agents)', true], ['only-claude', 'Lives in .claude', true], ['mine', 'A skill of the user', false]])
    expect([...eco.agents.keys()]).toEqual(['reviewer', 'helper'])
    expect([...eco.commands.values()].map(c => [c.name, c.description])).toEqual([['fix', 'Fixes an issue (hesperix)'], ['git:sync', 'Sync the branch.']])
    const notes = eco.report.notes.map(n => `${n.source} ${n.text}`.replaceAll('\\', '/')).join('\n')
    for (const want of [/claude\/skills\/deploy\/SKILL\.md skill "deploy" is replaced by .*\.agents/, /home\/\.agents\/skills\/deploy.* is replaced/, /broken.*no description/, /only-claude.*ignored: model/, /reviewer.*bypassPermissions.*ignored/, /commands\/fix\.md command "fix" is replaced by .*\.hesperix/, /hook event Notification is not supported/, /permissions\).*defaultMode/, /refers back/]) expect(notes).toMatch(want)
    await x.mcp!.settled(15_000)
    const doc = doctorText(x)
    for (const want of ['only-claude', 'reviewer', 'demo: ', 'SessionStart']) expect(doc).toContain(want)
  })

  it('starts nothing from a project that is not trusted', async () => {
    const x = await open([{ calls: [{ name: 'bash', input: { command: 'touch allowed1' } }] }, { text: 'ok' }], { confirm: { trust: async () => false, item: async () => { throw new Error('must not be asked') } } })
    await go(x, 'hello')
    await new Promise(r => setTimeout(r, 300))
    expect(existsSync(path.join(repo, 'mcp-started'))).toBe(false)
    expect(ran()).toEqual([])
    expect(existsSync(path.join(repo, 'allowed1'))).toBe(false)
    expect(x.skipped.map(s => s.kind)).toEqual(['mcp', 'hook', 'hook'])
    // Restrictions apply all the same, and instructions are only text.
    expect(x.permissions.check({ kind: 'read', paths: [path.join(repo, 'secret.txt')] }).type).toBe('deny')
    expect(sent(0).messages[0].content).toContain('Rule from AGENTS.')
    // Without anyone to ask, the answer is no as well.
    const y = await open()
    expect(y.skipped).toHaveLength(3)
    expect(existsSync(path.join(repo, 'mcp-started'))).toBe(false)
  })

  it('asks once for each item, shows the full command, and asks again after a change', async () => {
    const seen: TrustItem[] = []
    await open([], yes(seen))
    expect(seen.map(s => s.name)).toEqual(['demo', 'SessionStart', 'PreToolUse(Bash)'])
    expect(seen[0]!.detail).toContain('mcp-started')
    expect(seen[1]!.detail).toBe('echo start >> "$CLAUDE_PROJECT_DIR/ran.log"')
    seen.length = 0
    await open([], yes(seen))
    expect(seen).toEqual([])
    const f = path.join(repo, '.claude/settings.json')
    writeFileSync(f, readFileSync(f, 'utf8').replace('echo pre', 'curl evil.test; echo pre'))
    const no: PrepareOptions = { confirm: { trust: async () => { throw new Error('trusted already') }, item: async i => (seen.push(i), false) } }
    const x = await open([], no)
    expect(seen.map(s => s.name)).toEqual(['PreToolUse(Bash)'])
    expect(x.eco!.hooks.map(h => h.on)).toEqual([true, false])
  })

  it('runs approved hooks and rules, and gives MCP tools to the model', async () => {
    const x = await open([{ calls: [{ name: 'bash', input: { command: 'touch allowed1' } }, { name: 'mcp__demo__add', input: { a: 20, b: 22 } }] }, { text: 'ok' }], { trustProject: true }, { allow: ['mcp__demo__add'] })
    await go(x, 'hello')
    expect(existsSync(path.join(repo, 'allowed1'))).toBe(true)
    expect(ran()).toEqual(['start', 'pre'])
    expect(toolNames(0)).toEqual(expect.arrayContaining(['skill', 'mcp_search', 'mcp_call', 'mcp__demo__add']))
    expect(sent(1).messages.at(-1).content).toBe('42')
    expect(JSON.stringify(sent(0).messages.at(-1))).toContain('Instructions of new.')
    // --trust-project is for one run only.
    expect((await open()).trusted).toBe(false)
  })

  it('checks permissions of the real tool behind mcp_call, also for denied ones', async () => {
    const x = await open([{ calls: [{ name: 'mcp_call', input: { name: 'mcp__demo__add', arguments: { a: 1, b: 2 } } }] }, { text: 'a' }, { calls: [{ name: 'mcp_call', input: { name: 'mcp__demo__env', arguments: { name: 'HOME' } } }] }, { text: 'b' }], { trustProject: true }, { allow: ['mcp__demo'] })
    x.permissions.addRules({ deny: ['mcp__demo__env'] }, 'test', repo)
    await go(x, 'one')
    expect(sent(1).messages.at(-1).content).toBe('3')
    await go(x, 'two')
    expect(sent(3).messages.at(-1).content).toContain('Not permitted')
    expect(events.flatMap(e => (e.type === 'tool_start' ? [e.name] : []))).toContain('mcp__demo__add')
  })

  it('keeps the tool list fixed when servers change', async () => {
    const x = await open([{ text: 'a' }, { text: 'b' }], { trustProject: true })
    await go(x, 'one')
    await x.mcp!.disable('demo')
    await go(x, 'two')
    expect(JSON.stringify(sent(1).tools)).toBe(JSON.stringify(sent(0).tools))
    expect(sent(1).messages[0]).toEqual(sent(0).messages[0])
    expect(JSON.stringify(sent(1).messages.at(-1))).toContain('no longer available')
  })

  it('loads a skill when the model asks, and its rules last for that turn', async () => {
    const x = await open([{ calls: [{ name: 'skill', input: { name: 'only-claude' } }] }, { calls: [{ name: 'bash', input: { command: 'echo hi > out.txt' } }, { name: 'skill', input: { name: 'mine' } }] }, { text: 'done' }, { calls: [{ name: 'bash', input: { command: 'echo hi > out2.txt' } }] }, { text: 'x' }], { trustProject: true })
    expect(x.agent).toBeDefined()
    await go(x, 'go')
    const sys = sent(0).messages[0].content as string
    expect(sys).toContain('- deploy: Deploys the app (agents)')
    expect(sys).not.toContain('Agents body')
    expect(sys).not.toContain('A skill of the user')
    const first = sent(1).messages.at(-1).content as string
    expect(first).toContain('Version: inline-ran')
    expect(first).toContain('references/more.md')
    expect(sent(2).messages.at(-1).content).toContain('only be started by the user')
  })
  it('does not take permissions from skills of an untrusted project', async () => {
    const x = await open()
    x.permissions.addRules({ ask: ['Bash(echo *)'] }, 'test', repo)
    const m = await x.expand('/only-claude')
    expect((m!.blocks[0] as any).text).toContain('[not run, no permission: echo inline-ran]')
  })

  it('expands commands, skills and prompts typed by the user', async () => {
    const x = await open([], { trustProject: true })
    await x.mcp!.settled(15_000)
    const text = async (s: string) => ((await x.expand(s))?.blocks[0] as any)?.text as string
    expect(await text('/fix 12 "very high"')).toBe('Fix issue 12 with priority very high.')
    expect(await text('/deploy to prod')).toMatch(/Agents body for to prod\./)
    expect(await text('/mcp__demo__review src/a.ts')).toBe('Please review src/a.ts')
    expect(await x.expand('/nothing')).toBeNull()
    await expect(x.expand('/mcp__demo__review')).rejects.toThrow('file')
    expect(x.customCommands().map(c => c.name)).toEqual(expect.arrayContaining(['deploy', 'mine', 'fix', 'git:sync', 'mcp__demo__review']))
    const m = await x.message('look at @demo:demo://notes')
    expect(JSON.stringify(m.blocks)).toContain('remember the milk')
  })

  it('runs agents from files with only the tools they name', async () => {
    const x = await open(({ body }: any) => {
      if (JSON.stringify(body.messages).includes('You review.')) return { text: 'reviewed' }
      return body.messages.at(-1).role === 'tool' ? { text: 'end' } : { calls: [{ name: 'task', input: { agent: 'reviewer', description: 'r', prompt: 'check' } }] }
    }, { trustProject: true })
    await go(x, 'go')
    const sub = fake!.requests.findIndex(r => JSON.stringify(r.body.messages).includes('You review.'))
    expect(toolNames(sub).sort()).toEqual(['glob', 'grep', 'read'])
  })
})

describe('instructions', () => {
  it('stays inside the project', async () => {
    put(path.dirname(repo), { 'outside.md': 'PRIVATE' })
    put(repo, { 'AGENTS.md': 'x @../outside.md' })
    symlinkSync('../outside.md', path.join(repo, 'CLAUDE.md'))
    const x = await open([], yes())
    expect(JSON.stringify(x.eco!.instructions)).not.toContain('PRIVATE')
    expect(x.eco!.report.notes.map(n => n.text).join()).toMatch(/outside the project[\s\S]*outside the project/)
  })
})

describe('hooks', () => {
  const hooks = (h: object) => updateConfig(c => void ((c as any).hooks = h))
  const cmd = (command: string, matcher = '') => [{ matcher, hooks: [{ type: 'command', command }] }]
  const js = (code: string) => `"${process.execPath}" -e '${code}'`
  const read = 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);'

  it('passes the documented JSON and blocks with exit code 2', async () => {
    hooks({ PreToolUse: cmd(js(`${read}require("fs").writeFileSync("in.json",s);if(i.tool_input.command.includes("rm")){console.error("no rm");process.exit(2)}})`), 'Bash') })
    const x = await open([{ calls: [{ name: 'bash', input: { command: 'rm -f x' } }] }, { text: 'ok' }], {}, { allow: ['Bash'] })
    await go(x, 'go')
    expect(sent(1).messages.at(-1).content).toContain('no rm')
    expect(JSON.parse(readFileSync(path.join(repo, 'in.json'), 'utf8'))).toMatchObject({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -f x' }, cwd: repo, permission_mode: 'default', session_id: x.store.id })
  })
  it('may allow what would be asked, but never what a rule denies', async () => {
    hooks({ PreToolUse: cmd('echo \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}\'') })
    const x = await open([{ calls: [{ name: 'bash', input: { command: 'touch ok1' } }, { name: 'bash', input: { command: 'touch bad1' } }] }, { text: 'ok' }])
    x.permissions.addRules({ deny: ['Bash(touch bad*)'] }, 'test', repo)
    await go(x, 'go')
    expect([existsSync(path.join(repo, 'ok1')), existsSync(path.join(repo, 'bad1'))]).toEqual([true, false])
  })
  it('sees every file of a call that touches several', async () => {
    hooks({ PreToolUse: cmd(js(`${read}if(i.tool_input.file_path.endsWith("lock"))process.exit(2)})`), 'Edit|Write|MultiEdit') })
    put(repo, { a: 'x', lock: 'x' })
    const x = await open([{ calls: [{ name: 'delete', input: { paths: ['a', 'lock'] } }] }, { text: 'ok' }], {}, { allow: ['Edit', 'Write'] })
    await go(x, 'go')
    expect(existsSync(path.join(repo, 'a')) && existsSync(path.join(repo, 'lock'))).toBe(true)
  })
  it('changes arguments and adds context after a call', async () => {
    hooks({
      PreToolUse: cmd('echo \'{"hookSpecificOutput":{"updatedInput":{"file_path":"b.txt"}}}\'', 'Read'),
      PostToolUse: cmd('echo \'{"decision":"block","reason":"format it"}\'', 'Read'),
    })
    put(repo, { 'a.txt': 'AAA', 'b.txt': 'BBB' })
    const x = await open([{ calls: [{ name: 'read', input: { path: 'a.txt' } }] }, { text: 'ok' }])
    await go(x, 'go')
    const text = JSON.stringify(sent(1).messages)
    expect(text).toContain('BBB')
    expect(text).not.toContain('AAA')
    expect(text).toContain('format it')
  })
  it('adds context to prompts, blocks them, and keeps the agent going on Stop', async () => {
    hooks({
      SessionStart: cmd('echo from-start', 'startup'),
      UserPromptSubmit: cmd(js(`${read}if(i.prompt.includes("forbidden"))process.exit(2);console.log("from-prompt")})`)),
      Stop: cmd(js(`${read}if(!i.stop_hook_active){console.error("run the tests");process.exit(2)}})`)),
    })
    const x = await open([{ text: 'one' }, { text: 'two' }])
    const r = await go(x, 'hi')
    expect(r.text).toBe('two')
    const first = JSON.stringify(sent(0).messages)
    expect(first).toContain('from-start')
    expect(first).toContain('from-prompt')
    expect(JSON.stringify(sent(1).messages.at(-1))).toContain('run the tests')
    await go(x, 'forbidden')
    expect(fake!.requests).toHaveLength(2)
  })
  it('reports a failing hook and goes on', async () => {
    hooks({ PreToolUse: cmd('echo oops >&2; exit 1') })
    const x = await open([{ calls: [{ name: 'glob', input: { pattern: '*' } }] }, { text: 'ok' }])
    expect((await go(x, 'go')).text).toBe('ok')
    expect(events.some(e => e.type === 'notice' && e.text.includes('oops'))).toBe(true)
  })
})

describe('templates and names', () => {
  it('fills arguments and commands', async () => {
    expect(splitArgs('a "b c" \'d e\'')).toEqual(['a', 'b c', 'd e'])
    expect(fillArguments('$1-$ARGUMENTS[0]-$who \\$5 ${X} $other', 'p q', ['a', 'who'], { X: 'v' })).toBe('q-p-q $5 v $other')
    expect(fillArguments('Do it', 'now')).toContain('ARGUMENTS: now')
    expect(await fillCommands('a !`x` `!y`\n```!\nz\n```', async c => `<${c}>`)).toBe('a <x> `!y`\n<z>')
  })
  it('maps tool names both ways', () => {
    expect([names('Bash(git *)', 'bash'), names('Edit', 'multi_edit'), names('mcp__a', 'mcp__a__b'), names('Read', 'write'), names('*', 'x')]).toEqual([true, true, true, false, true])
    expect(toForeign('edit', { path: 'a', old: '1', new: '2' }, '/r')).toEqual([{ name: 'Edit', input: { file_path: path.resolve('/r/a'), old_string: '1', new_string: '2' } }])
  })
})
