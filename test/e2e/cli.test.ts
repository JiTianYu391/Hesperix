import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ecoRepo, MCP_SERVER } from '../helpers/eco-repo.ts'
import { cli, type Sandbox, sandbox } from '../helpers/cli.ts'
import { type FakeProvider, startFake } from '../helpers/fake-provider.ts'

let fake: FakeProvider
let s: Sandbox
beforeEach(async () => {
  fake = await startFake()
  s = sandbox(fake.url)
})
afterEach(() => fake.close())

describe('hesperix -p', () => {
  it('runs the tool loop and prints the answer', async () => {
    fake.script = [{ calls: [{ name: 'read', input: { path: 'a.txt' } }] }, { calls: [{ name: 'edit', input: { path: 'a.txt', old: 'one', new: 'two' } }] }, { text: 'Changed it.' }]
    writeFileSync(path.join(s.repo, 'a.txt'), 'one\n')
    const r = await cli(['-p', 'change', '--permission-mode', 'accept-edits'], s)
    expect(r).toMatchObject({ code: 0, out: 'Changed it.\n' })
    expect(readFileSync(path.join(s.repo, 'a.txt'), 'utf8')).toBe('two\n')
  })
  it('refuses unapproved changes, says so on stderr, and honours --allow', async () => {
    const call = { calls: [{ name: 'bash', input: { command: 'touch x' } }] }
    fake.script = [call, { text: 'no' }, call, { text: 'yes' }]
    const a = await cli(['-p', 'go'], s)
    expect(a.err).toContain('Not permitted')
    expect(() => statSync(path.join(s.repo, 'x'))).toThrow()
    await cli(['-p', 'go', '--allow', 'Bash(touch *)'], s)
    statSync(path.join(s.repo, 'x'))
  })
  it('accepts piped input and prints json', async () => {
    fake.script = [{ text: 'sum' }]
    const r = await cli(['-p', 'summarise', '--output', 'json'], s, 'piped text')
    expect(JSON.parse(r.out)).toMatchObject({ type: 'result', status: 'done', result: 'sum', model: 'fake/fake-large', steps: 1, usage: { input_tokens: 100, output_tokens: 20 } })
    expect(fake.requests[0]!.body.messages[1].content).toContain('<stdin>\npiped text')
  })
  it('streams json lines', async () => {
    fake.script = [{ thinking: 'hmm', calls: [{ name: 'glob', input: { pattern: '*' } }] }, { text: 'ok' }]
    const r = await cli(['-p', 'x', '--output', 'stream-json'], s)
    const lines = r.out.trim().split('\n').map(l => JSON.parse(l))
    expect([...new Set(lines.map(l => l.type))]).toEqual(['thinking', 'usage', 'tool_start', 'tool_end', 'text', 'result'])
  })
  it('uses meaningful exit codes', async () => {
    fake.script = [{ status: 401 }]
    const r = await cli(['-p', 'x'], s)
    expect(r.code).toBe(1)
    expect(r.err).toContain('Invalid key')
    expect((await cli(['-p', 'x', '--output', 'xml'], s)).code).toBe(2)
    expect((await cli(['-p', 'x', '--effort', 'bogus'], s)).err).toContain('has no level')
    expect((await cli(['-p', 'x'], sandbox())).code).toBe(2)
    fake.models = [{ id: 'other' }]
    expect((await cli(['-p', 'x'], sandbox(fake.url))).err).toContain('no longer offered')
  })
  it('continues the last session', async () => {
    await cli(['-p', 'first'], s)
    await cli(['-p', 'second', '--continue'], s)
    expect(fake.requests[1]!.body.messages.map((m: any) => m.content.split('\n\n<reminder>')[0])).toEqual([expect.any(String), 'first', 'done', 'second'])
  })
})

describe('hesperix provider', () => {
  it('adds a custom endpoint after checking the key, lists, tests and removes it', async () => {
    const n = sandbox()
    fake.modelsStatus = 401
    const args = ['provider', 'add', 'custom', '--name', 'My Box', '--base-url', `${fake.url}/v1`, '--protocol', 'openai', '--header', 'X-Team: a', '--key-stdin', '--model', 'fake-large']
    const bad = await cli(args, n, 'sk-wrong-wrong\n')
    expect(bad).toMatchObject({ code: 1 })
    expect(bad.out).toContain('Invalid key')
    fake.modelsStatus = 200
    expect((await cli(args, n, 'sk-right-right\n')).code).toBe(0)
    expect(fake.modelRequests.at(-1)!.headers).toMatchObject({ authorization: 'Bearer sk-right-right', 'x-team': 'a' })
    expect(readFileSync(path.join(n.home, '.hesperix/config.json'), 'utf8')).not.toContain('sk-right')
    expect((await cli(['provider', 'list'], n)).out).toMatch(/my-box .*key stored.*fake-large/)
    expect((await cli(['provider', 'test'], n)).out).toContain('✓ my-box')
    expect((await cli(['-p', 'hi'], n)).out).toBe('done\n')
    expect((await cli(['provider', 'remove', 'my-box'], n)).code).toBe(0)
    expect((await cli(['provider', 'list'], n)).out).toContain('No providers')
  })
  it('prints version and help', async () => {
    expect((await cli(['--version'], s)).out).toMatch(/^\d+\.\d+\.\d+/)
    expect((await cli(['--help'], s, '', { LANG: 'zh_CN.UTF-8' })).out).toContain('用法')
  })
})

describe('project files of other agents', () => {
  beforeEach(() => ecoRepo(s.repo, s.home))
  it('-p loads nothing unapproved and says so, unless told to trust', async () => {
    s = sandbox(fake.url, {}, { trusted: false })
    ecoRepo(s.repo, s.home)
    const a = await cli(['-p', 'hi'], s)
    expect(a.code).toBe(0)
    expect(a.err).toMatch(/MCP server demo[\s\S]*hook SessionStart[\s\S]*allow rules[\s\S]*not trusted/)
    expect(existsSync(path.join(s.repo, 'mcp-started'))).toBe(false)
    expect(existsSync(path.join(s.repo, 'ran.log'))).toBe(false)
    const b = await cli(['-p', '/fix 7 high', '--trust-project'], s)
    expect(b.err).not.toMatch(/Not loaded|not trusted/)
    expect(existsSync(path.join(s.repo, 'mcp-started'))).toBe(true)
    expect(JSON.stringify(fake.requests.at(-1)!.body.messages)).toContain('Fix issue 7 with priority high.')
    expect(JSON.stringify(fake.requests.at(-1)!.body.tools)).toContain('mcp__demo__add')
  })
  it('doctor lists sources, replaced entries and server states', async () => {
    const r = await cli(['doctor'], s)
    expect(r.out).toMatch(/demo: not approved[\s\S]*is replaced by/)
    expect(r.out).toContain(path.join('.agents/skills/deploy/SKILL.md'))
    expect(r.code).toBe(1)
  })
})

describe('hesperix mcp', () => {
  it('adds, lists and removes servers', async () => {
    expect((await cli(['mcp', 'add', 'demo', '-e', 'A=1', '--', process.execPath, MCP_SERVER, 'legacy'], s)).code).toBe(0)
    const file = path.join(s.home, '.hesperix/mcp.json')
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    expect((await cli(['mcp', 'add', 'demo', '--', 'x'], s)).code).toBe(2)
    expect((await cli(['mcp', 'list'], s)).out).toMatch(/demo\s+connected · 5 tools/)
    fake.script = [{ calls: [{ name: 'mcp__demo__add', input: { a: 1, b: 2 } }] }, { text: 'three' }]
    expect((await cli(['-p', 'go', '--allow', 'mcp__demo'], s)).out).toBe('three\n')
    expect(fake.requests[1]!.body.messages.at(-1).content).toBe('3')
    expect((await cli(['mcp', 'remove', 'demo'], s)).code).toBe(0)
    expect((await cli(['mcp', 'list'], s)).out).toContain('No MCP servers')
  })
  it('imports only after confirmation and never copies a secret', async () => {
    writeFileSync(path.join(s.home, '.claude.json'), JSON.stringify({ mcpServers: { gh: { command: 'npx', args: ['gh-mcp'], env: { GITHUB_TOKEN: 'ghp_abcdefgh12345678' } } } }))
    const dry = await cli(['mcp', 'import', '--from', 'claude'], s)
    expect(dry.code).toBe(2)
    expect(dry.out).toMatch(/\+ gh \(new\)[\s\S]*GITHUB_TOKEN=\$\{GITHUB_TOKEN\}/)
    const file = path.join(s.home, '.hesperix/mcp.json')
    expect(existsSync(file)).toBe(false)
    const r = await cli(['mcp', 'import', '--from', 'claude', '--yes'], s)
    expect(r.code).toBe(0)
    expect(readFileSync(file, 'utf8')).toContain('${GITHUB_TOKEN}')
    expect(readFileSync(file, 'utf8') + dry.out + r.out).not.toContain('ghp_')
  })
})
