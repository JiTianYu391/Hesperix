import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { type ClientConnection, client, methods, ndJsonStream, PROTOCOL_VERSION, type RequestPermissionRequest, type SessionUpdate } from '@agentclientprotocol/sdk'
import { afterEach, expect, it } from 'vitest'
import { BIN, type Sandbox, sandbox } from '../helpers/cli.ts'
import { type FakeProvider, type Script, startFake } from '../helpers/fake-provider.ts'

const A = methods.agent
let fake: FakeProvider | undefined
let child: ChildProcess | undefined
afterEach(async () => {
  child?.kill()
  await fake?.close()
  fake = child = undefined
})

interface Editor {
  s: Sandbox
  con: ClientConnection
  updates: SessionUpdate[]
  asked: RequestPermissionRequest[]
  answer: string
  raw: string[]
  said(kind?: string): string
}
async function editor(script: Script, o: { configured?: boolean; sandbox?: Sandbox } = {}): Promise<Editor> {
  fake = await startFake(script)
  const s = o.sandbox ?? sandbox(o.configured === false ? undefined : fake.url)
  child = spawn(process.execPath, [BIN, 'acp'], { cwd: s.repo, env: { ...process.env, ...s.env } as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'inherit'] })
  const e: Editor = { s, updates: [], asked: [], answer: 'once', raw: [], con: undefined as never, said: (kind = 'agent_message_chunk') => e.updates.flatMap(u => (u.sessionUpdate === kind && 'content' in u && u.content && 'text' in u.content ? [u.content.text] : [])).join('') }
  child.stdout!.on('data', d => e.raw.push(String(d)))
  e.con = client({ name: 'test-editor' })
    .onNotification(methods.client.session.update, ({ params }) => void e.updates.push(params.update))
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      e.asked.push(params)
      return { outcome: { outcome: 'selected', optionId: e.answer } }
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>))
  const r = await e.con.agent.request(A.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { auth: { terminal: true } } })
  expect(r.protocolVersion).toBe(PROTOCOL_VERSION)
  expect(r.agentInfo?.name).toBe('hesperix')
  return e
}
const say = (e: Editor, sessionId: string, text: string) => e.con.agent.request(A.session.prompt, { sessionId, prompt: [{ type: 'text', text }] })
const until = async (f: () => boolean) => {
  for (let i = 0; i < 200 && !f(); i++) await new Promise(r => setTimeout(r, 25))
  expect(f()).toBe(true)
}

it('runs a task with tools, asks the editor and shows diffs, then loads the session again', async () => {
  const e = await editor([
    { thinking: 'hmm', text: 'I will change it.', calls: [{ name: 'read', input: { path: 'a.txt' } }] },
    { calls: [{ name: 'edit', input: { path: 'a.txt', old: 'one', new: 'ONE', old_string: 'one', new_string: 'ONE' } }] },
    { calls: [{ name: 'bash', input: { command: 'echo hi; touch made' } }, { name: 'todo', input: { items: [{ text: 'step', status: 'completed' }] } }] },
    { text: 'Done.' },
  ])
  writeFileSync(path.join(e.s.repo, 'a.txt'), 'one\ntwo\n')
  mkdirSync(path.join(e.s.repo, '.claude/commands'), { recursive: true })
  writeFileSync(path.join(e.s.repo, '.claude/commands/hello.md'), '---\ndescription: Says hello\n---\nhello')
  const n = await e.con.agent.request(A.session.new, { cwd: e.s.repo, mcpServers: [{ name: 'ed', command: process.execPath, args: [path.resolve('test/helpers/mcp-server.mjs'), 'modern'], env: [] }] })
  expect(n.modes?.availableModes.map(m => m.id)).toContain('bypass')
  expect(n.modes?.currentModeId).toBe('default')
  expect(n.configOptions?.map(c => [c.id, c.currentValue])).toEqual([['mode', 'default'], ['model', 'fake/fake-large'], ['effort', 'auto']])
  const r = await say(e, n.sessionId, 'change it')
  expect(r.stopReason).toBe('end_turn')
  expect(e.said()).toBe('I will change it.Done.')
  expect(e.said('agent_thought_chunk')).toContain('hmm')
  expect(readFileSync(path.join(e.s.repo, 'a.txt'), 'utf8')).toBe('ONE\ntwo\n')
  expect(existsSync(path.join(e.s.repo, 'made'))).toBe(true)
  expect(e.asked).toHaveLength(2)
  expect(e.asked[0]!.toolCall.content).toContainEqual({ type: 'diff', path: path.join(e.s.repo, 'a.txt'), oldText: 'one\ntwo', newText: 'ONE\ntwo' })
  expect(JSON.stringify(e.asked[1])).toContain('touch made')
  // Questions belong to calls the editor already knows.
  const known = new Set(e.updates.flatMap(u => (u.sessionUpdate === 'tool_call' ? [u.toolCallId] : [])))
  for (const a of e.asked) expect(known.has(a.toolCall.toolCallId)).toBe(true)
  expect(e.updates.filter(u => u.sessionUpdate === 'tool_call_update' && u.status === 'completed')).toHaveLength(4)
  expect(e.updates.find(u => u.sessionUpdate === 'plan')).toMatchObject({ entries: [{ content: 'step', status: 'completed' }] })
  expect(JSON.stringify(e.updates.filter(u => u.sessionUpdate === 'available_commands_update').at(-1))).toMatch(/compact.*hello.*mcp__ed__review/)
  // The editor's server is available to the model.
  expect(fake!.requests[0]!.body.tools.map((t: any) => t.function.name)).toContain('mcp__ed__add')

  const list = await e.con.agent.request(A.session.list, { cwd: e.s.repo })
  expect(list.sessions).toMatchObject([{ sessionId: n.sessionId, title: 'change it' }])
  const before = e.updates.length
  await e.con.agent.request(A.session.load, { cwd: e.s.repo, sessionId: n.sessionId, mcpServers: [] })
  await until(() => e.updates.slice(before).some(u => u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text' && u.content.text === 'Done.'))
  expect(e.updates.slice(before).map(u => u.sessionUpdate).slice(0, 4)).toEqual(['user_message_chunk', 'agent_thought_chunk', 'agent_message_chunk', 'tool_call'])
  fake!.script = [{ text: 'again' }]
  // Every line on stdout is a protocol message.
  for (const l of e.raw.join('').trim().split('\n')) expect(JSON.parse(l).jsonrpc).toBe('2.0')
})

it('stops on cancel, keeps the modes and refuses bad options', async () => {
  const e = await editor(req => (JSON.stringify(req.body.messages).includes('zzwrite') ? { calls: [{ name: 'write', input: { path: 'x.txt', content: 'x' } }] } : { text: 'long '.repeat(500), delayMs: 20 }))
  const { sessionId } = await e.con.agent.request(A.session.new, { cwd: e.s.repo, mcpServers: [] })
  const run = say(e, sessionId, 'go')
  await until(() => e.said().length > 20)
  await expect(say(e, sessionId, 'second')).rejects.toThrow()
  await e.con.agent.notify(A.session.cancel, { sessionId })
  expect((await run).stopReason).toBe('cancelled')
  await e.con.agent.request(A.session.setMode, { sessionId, modeId: 'bypass' })
  await e.con.agent.request(A.session.setMode, { sessionId, modeId: 'plan' })
  await expect(e.con.agent.request(A.session.setMode, { sessionId, modeId: 'unknown' })).rejects.toThrow()
  await expect(e.con.agent.request(A.session.setConfigOption, { sessionId, configId: 'effort', value: 'nope' })).rejects.toThrow()
  const o = await e.con.agent.request(A.session.setConfigOption, { sessionId, configId: 'effort', value: 'supercode' })
  expect(o.configOptions.map(c => c.currentValue)).toEqual(['plan', 'fake/fake-large', 'supercode'])
  await say(e, sessionId, 'zzwrite').catch(() => {})
  expect(e.asked).toHaveLength(0)
  expect(existsSync(path.join(e.s.repo, 'x.txt'))).toBe(false)
})

it('says what to do when no model is set up, and ends with the editor', async () => {
  const e = await editor([], { configured: false })
  await expect(e.con.agent.request(A.session.new, { cwd: e.s.repo, mcpServers: [] })).rejects.toMatchObject({ code: -32000, message: expect.stringContaining('Run hesperix') })
  const gone = new Promise(r => child!.once('exit', r))
  child!.stdin!.end()
  expect(await gone).toBe(0)
})
