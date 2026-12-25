import { readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
    expect((await cli(['-p', 'x', '--effort', 'max'], s)).err).toContain('has no level')
    expect((await cli(['-p', 'x'], sandbox())).code).toBe(2)
    fake.models = [{ id: 'other' }]
    expect((await cli(['-p', 'x'], sandbox(fake.url))).err).toContain('no longer offered')
  })
  it('continues the last session', async () => {
    await cli(['-p', 'first'], s)
    await cli(['-p', 'second', '--continue'], s)
    expect(fake.requests[1]!.body.messages.map((m: any) => m.content)).toEqual([expect.any(String), 'first', 'done', 'second'])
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
