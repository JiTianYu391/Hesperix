import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Report } from '../../src/compat/sources.ts'
import { expandVars, loadServers, parseServer, type ServerConfig, type ServerSpec } from '../../src/mcp/config.ts'
import { candidates, withoutSecrets } from '../../src/mcp/import.ts'
import { McpManager } from '../../src/mcp/manager.ts'
import { fitsDirectly, lookupTools, mcpTools, searchTools, toolName, toOutput } from '../../src/mcp/tools.ts'
import type { Tool, ToolContext } from '../../src/tools/tool.ts'
import { startMcpHttp } from '../helpers/mcp-http.ts'

const SERVER = path.join(import.meta.dirname, '../helpers/mcp-server.mjs')
let home: string
let dir: string
let m: McpManager
const closers: (() => Promise<void>)[] = []
beforeEach(() => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'hx-mcp-')))
  home = process.env.HESPERIX_HOME = path.join(base, 'home')
  process.env.HESPERIX_NO_KEYRING = '1'
  dir = path.join(base, 'repo')
  mkdirSync(home)
  mkdirSync(dir)
  m = new McpManager({ cwd: dir, root: dir })
})
afterEach(async () => {
  delete process.env.HESPERIX_MCP_CONNECT_TIMEOUT_MS
  await m.close()
  for (const c of closers.splice(0)) await c()
})
const cfg = (name: string, spec: ServerSpec): ServerConfig => ({ name, spec, scope: 'user', source: 'test', key: name })
const node = (...args: string[]): ServerSpec => ({ command: process.execPath, args: [SERVER, ...args] })
const ctx = { cwd: '', signal: new AbortController().signal, progress() {} } as unknown as ToolContext
const call = (t: Tool | undefined, i: Record<string, unknown>) => t!.run(t!.parse(i) as never, ctx)
const find = (n: string) => mcpTools(m).find(t => t.name === n)

const noKeep = { keep: () => undefined }
describe('MCP servers', () => {
  it.each([['modern', 'new'], ['legacy', 'old']] as const)('talks to a %s server over stdio', async (era, label) => {
    m.add(cfg('demo', node(era)), 'run')
    await m.settled(20_000)
    const s = m.get('demo')!
    expect(s).toMatchObject({ status: 'ready', era, version: `${label} 1.2.3`, instructions: `Instructions of ${label}.` })
    expect(s.tools.map(t => t.name).sort()).toEqual(['add', 'die', 'env', 'fail', 'picture'])
    expect(await call(find('mcp__demo__add'), { a: 2, b: 3 })).toMatchObject({ text: '5' })
    expect(await call(find('mcp__demo__fail'), {})).toMatchObject({ text: 'it broke', isError: true })
    expect((await call(find('mcp__demo__picture'), {})).images).toEqual([{ type: 'image', mediaType: 'image/png', data: 'aGk=' }])
    expect(await m.prompt('demo', 'review', { file: 'a.ts' })).toBe('Please review a.ts')
    expect(await m.read('demo', 'demo://notes')).toBe('remember the milk')
  })
  it.each(['modern', 'legacy'] as const)('talks to a %s server over HTTP and sends the headers', async era => {
    const h = await startMcpHttp({ mode: era })
    closers.push(h.close)
    process.env.HX_TEST_TOKEN = 't1'
    m.add(cfg('web', { type: 'http', url: h.url, headers: { 'X-Team': '${HX_TEST_TOKEN}' } }), 'run')
    await m.settled(20_000)
    expect(m.get('web')).toMatchObject({ status: 'ready', era })
    expect(await call(find('mcp__web__echo'), { text: 'hi' })).toMatchObject({ text: 'echo hi' })
    expect(h.state.requests.every(r => r.headers['x-team'] === 't1')).toBe(true)
  })
  it('keeps the others running when servers crash, hang or are misconfigured', async () => {
    process.env.HESPERIX_MCP_CONNECT_TIMEOUT_MS = '1500'
    m.add(cfg('good', node('modern')), 'run')
    m.add(cfg('crash', node('crash')), 'run')
    m.add(cfg('hang', node('hang')), 'run')
    m.add(cfg('missing', { command: 'no-such-program-hx' }), 'run')
    m.add(cfg('novar', { command: '${HX_NOT_SET}' }), 'run')
    await m.settled(20_000)
    expect(m.servers.map(s => [s.config.name, s.status])).toEqual([['good', 'ready'], ['crash', 'failed'], ['hang', 'failed'], ['missing', 'failed'], ['novar', 'failed']])
    expect(m.get('crash')!.error).toContain('cannot find the database')
    expect(m.get('novar')!.error).toContain('HX_NOT_SET')
    expect(await call(find('mcp__good__add'), { a: 1, b: 1 })).toMatchObject({ text: '2' })
  })
  it('brings a crashed server back with the next call', async () => {
    m.add(cfg('demo', node('modern')), 'run')
    await m.settled(20_000)
    const add = find('mcp__demo__add')
    await expect(call(find('mcp__demo__die'), {})).rejects.toThrow(/demo/)
    expect(m.get('demo')!.status).toBe('failed')
    expect(await call(add, { a: 4, b: 4 })).toMatchObject({ text: '8' })
  })
  it('does not hand model keys to servers unless the settings name them', async () => {
    process.env.OPENAI_API_KEY = 'sk-secret'
    try {
      m.add(cfg('a', node('modern')), 'run')
      m.add(cfg('b', { ...node('modern'), env: { OPENAI_API_KEY: '${OPENAI_API_KEY}' } }), 'run')
      await m.settled(20_000)
      expect((await call(find('mcp__a__env'), { name: 'OPENAI_API_KEY' })).text).toBe('unset')
      expect((await call(find('mcp__b__env'), { name: 'OPENAI_API_KEY' })).text).toBe('sk-secret')
    } finally {
      delete process.env.OPENAI_API_KEY
    }
  })
  it('starts nothing that is off or waiting', async () => {
    const marker = path.join(dir, 'started')
    m.add(cfg('a', node('modern', marker)), 'off')
    m.add(cfg('b', node('modern', marker)), 'waiting')
    await m.settled(500)
    await new Promise(r => setTimeout(r, 300))
    expect(existsSync(marker)).toBe(false)
  })
})

describe('login', () => {
  it('logs in through the browser, stores the token privately and uses it again', async () => {
    const h = await startMcpHttp({ mode: 'modern', auth: true })
    closers.push(h.close)
    process.env.HESPERIX_BROWSER = 'true'
    const c = cfg('safe', { type: 'http', url: h.url })
    m.add(c, 'run')
    await m.settled(20_000)
    expect(m.get('safe')!.status).toBe('auth')
    // A page that does not know the secret value gets nowhere.
    let forged = 0
    await m.login('safe', {
      show(url) {
        if (!url.startsWith('http')) return
        const back = new URL(new URL(url).searchParams.get('redirect_uri')!)
        void fetch(`${back.href}?code=x&state=wrong`)
          .then(r => (forged = r.status))
          .then(() => fetch(url))
      },
    })
    expect(forged).toBe(404)
    expect(m.get('safe')!.status).toBe('ready')
    expect(await call(find('mcp__safe__echo'), { text: 'in' })).toMatchObject({ text: 'echo in' })
    const file = path.join(home, '.hesperix/mcp-tokens.json')
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    await m.close()
    m = new McpManager({ cwd: dir, root: dir })
    m.add(c, 'run')
    await m.settled(20_000)
    expect(m.get('safe')!.status).toBe('ready')
    // An expired token is renewed without the user.
    h.state.tokens.clear()
    await m.reconnect('safe')
    expect(m.get('safe')!.status).toBe('ready')
    expect(h.state).toMatchObject({ refreshed: 1, registered: 1 })
    await m.logout('safe')
    expect(m.get('safe')!.status).toBe('auth')
    expect(readFileSync(file, 'utf8')).not.toContain('refresh-1')
  })
  it('accepts a pasted address, but only from this login', async () => {
    const h = await startMcpHttp({ mode: 'modern', auth: true })
    closers.push(h.close)
    process.env.HESPERIX_BROWSER = 'true'
    m.add(cfg('safe', { type: 'http', url: h.url }), 'run')
    await m.settled(20_000)
    await expect(m.login('safe', { show() {}, paste: Promise.resolve('http://127.0.0.1:1/callback?code=x&state=evil') })).rejects.toThrow(/does not belong|不属于/)
    let go: (v: string) => void = () => {}
    const paste = new Promise<string>(r => (go = r))
    await m.login('safe', { paste, show: url => void fetch(url, { redirect: 'manual' }).then(r => go(r.headers.get('location')!)) })
    expect(m.get('safe')!.status).toBe('ready')
  })
})

describe('MCP configuration', () => {
  it('reads both files, prefers the project and explains what it cannot use', () => {
    writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { a: { command: 'project' }, bad: { args: [] }, odd: { command: 'x', color: 'red' }, off: { command: 'x', disabled: true } } }))
    mkdirSync(path.join(home, '.hesperix'), { recursive: true })
    writeFileSync(path.join(home, '.hesperix/mcp.json'), JSON.stringify({ mcpServers: { a: { command: 'user' }, b: { url: 'https://x.test/mcp' } } }))
    const r = new Report()
    const all = loadServers(dir, [], r)
    expect(all.map(s => [s.name, s.scope, s.spec.command ?? s.spec.url])).toEqual([['a', 'project', 'project'], ['odd', 'project', 'x'], ['b', 'user', 'https://x.test/mcp']])
    expect(r.notes.map(n => n.text).join('\n')).toMatch(/"bad" has no command[\s\S]*color[\s\S]*"a" is replaced by/)
  })
  it('gives an edited definition a new fingerprint', () => {
    const key = (o: object) => {
      writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { a: o } }))
      return loadServers(dir, [], new Report())[0]!.key
    }
    expect(key({ command: 'x', args: ['1'] })).toBe(key({ args: ['1'], command: 'x' }))
    expect(key({ command: 'x', args: ['1'] })).not.toBe(key({ command: 'x', args: ['2'] }))
  })
  it('expands variables with defaults', () => {
    expect(expandVars('${A}/${B:-b}/${C:-}', { A: '1' })).toBe('1/b/')
    expect(expandVars('${E:-d}', { E: '' })).toBe('d')
    expect(() => expandVars('${NOPE}', {})).toThrow('NOPE')
    expect(parseServer({ type: 'carrier-pigeon', url: 'x' })).toMatch(/unknown type/)
  })
})

describe('import', () => {
  it('replaces literal secrets everywhere with variables', () => {
    const { spec, secrets } = withoutSecrets('my-git', {
      command: 'npx', args: ['-y', '@scope/server', '--api-key', 'abcd1234', '--token=zzz9', 'postgres://u:pw@db/x', '/some/path'],
      env: { GITHUB_TOKEN: 'ghp_abcdefgh12345678', LOG: 'debug', REF: '${REF}', KEY: '${OK}' },
      headers: { Authorization: 'Bearer sk-abcdefghijk123', 'X-Region': 'eu' },
      url: 'https://x.test/mcp?api_key=q1w2e3&v=2',
    })
    const text = JSON.stringify(spec)
    for (const s of ['abcd1234', 'zzz9', 'pw@db', 'ghp_', 'sk-abc', 'q1w2e3']) expect(text).not.toContain(s)
    expect(spec).toMatchObject({ env: { GITHUB_TOKEN: '${GITHUB_TOKEN}', LOG: 'debug', KEY: '${OK}' }, headers: { Authorization: 'Bearer ${MY_GIT_TOKEN}', 'X-Region': 'eu' }, url: 'https://x.test/mcp?api_key=${MY_GIT_API_KEY_2}&v=2' })
    expect(spec.args!.slice(0, 3)).toEqual(['-y', '@scope/server', '--api-key'])
    expect(secrets).toHaveLength(6)
    expect(new Set(secrets.map(s => s.variable)).size).toBe(6)
  })
  it('reads the files of the four programs', async () => {
    const put = (f: string, s: string) => {
      mkdirSync(path.dirname(path.join(home, f)), { recursive: true })
      writeFileSync(path.join(home, f), s)
    }
    put('.claude.json', JSON.stringify({ mcpServers: { a: { type: 'stdio', command: 'one' } }, projects: { [dir]: { mcpServers: { local: { command: 'two' } } } } }))
    put('.cursor/mcp.json', JSON.stringify({ mcpServers: { c: { url: 'https://c.test', headers: { Authorization: 'Bearer ${env:C_KEY}' } } } }))
    put('.gemini/settings.json', JSON.stringify({ mcpServers: { g: { httpUrl: 'https://g.test', headers: { 'X-Key': '$G_KEY' } } } }))
    put('.codex/config.toml', '[mcp_servers.x]\ncommand = "npx"\nargs = ["-y", "srv"]\nenv_vars = ["X_KEY"]\ntool_timeout_sec = 5\n[mcp_servers.y]\nurl = "https://y.test"\nbearer_token_env_var = "Y_TOKEN"\n')
    const names = async (s: Parameters<typeof candidates>[0]) => (await candidates(s, dir)).found.map(c => [c.name, c.spec, c.secrets.length])
    expect(await names('claude')).toEqual([['a', { type: 'stdio', command: 'one' }, 0], ['local', { command: 'two' }, 0]])
    expect(await names('cursor')).toEqual([['c', { url: 'https://c.test', headers: { Authorization: 'Bearer ${C_KEY}' } }, 0]])
    expect(await names('gemini')).toEqual([['g', { url: 'https://g.test', headers: { 'X-Key': '${G_KEY}' } }, 0]])
    expect(await names('codex')).toEqual([['x', { command: 'npx', args: ['-y', 'srv'], env: { X_KEY: '${X_KEY}' }, timeout: 5000 }, 0], ['y', { url: 'https://y.test', headers: { Authorization: 'Bearer ${Y_TOKEN}' } }, 0]])
  })
})

describe('MCP tools', () => {
  const fake = (name: string, description: string): Tool => ({ name, label: name, description, schema: { type: 'object', properties: {} }, parse: i => i, title: () => '', access: () => ({ kind: 'tool', name }), run: async () => ({ text: name }) }) as Tool
  it('keeps names legal and unique', () => {
    expect(toolName('my server', 'do.it')).toBe('mcp__my_server__do_it')
    const long = 'x'.repeat(80)
    expect(toolName('s', `${long}1`)).toHaveLength(64)
    expect(toolName('s', `${long}1`)).not.toBe(toolName('s', `${long}2`))
  })
  it('searches and runs tools that are not in the list', async () => {
    const all = [fake('mcp__git__create_issue', 'Opens an issue'), fake('mcp__git__list', 'Lists issues'), fake('mcp__mail__send', 'Sends mail')]
    expect(searchTools(all, 'create issue', 5).map(t => t.name)[0]).toBe('mcp__git__create_issue')
    const [search, run] = lookupTools(() => all)
    expect((await call(search, { query: 'mail' })).text).toContain('mcp__mail__send')
    expect((await call(search, { query: 'zebra' })).text).toContain('git, mail')
    expect(run!.resolve!({ name: 'mcp__mail__send', arguments: { a: 1 } } as never)).toMatchObject({ tool: { name: 'mcp__mail__send' }, input: { a: 1 } })
    expect(() => run!.resolve!({ name: 'nope' } as never)).toThrow('mcp_search')
    expect(fitsDirectly(all)).toBe(true)
    expect(fitsDirectly(Array.from({ length: 41 }, (_, i) => fake(`t${i}`, '')))).toBe(false)
  })
  it('turns every kind of content into something readable', () => {
    expect(toOutput({ content: [{ type: 'resource', resource: { uri: 'a://b', text: 'body' } }, { type: 'resource_link', uri: 'c://d', name: 'n' }, { type: 'audio', data: '' }] }, noKeep).text).toMatch(/body[\s\S]*c:\/\/d "n"[\s\S]*audio content/)
    expect(toOutput({ structuredContent: { a: 1 } }, noKeep).text).toContain('"a": 1')
    expect(toOutput({ content: [{ type: 'text', text: 'y'.repeat(200_000) }] }, noKeep).text.length).toBeLessThan(61_000)
  })
})

it('normalizes shuffled MCP schema keys without reordering tuples or enum values', () => {
  const schema = (properties: object) => mcpTools({ servers: [{
    status: 'ready', config: { name: 's' }, tools: [{ name: 't', inputSchema: { type: 'object', properties } }],
  }] } as unknown as McpManager)[0]!.schema
  const one = schema({ z: { type: 'string', enum: ['z', 'a'] }, a: {} })
  const two = schema({ a: {}, z: { enum: ['z', 'a'], type: 'string' } })
  expect(JSON.stringify(one)).toEqual(JSON.stringify(two))
  expect(one.properties).toMatchObject({ z: { enum: ['z', 'a'] } })
})
