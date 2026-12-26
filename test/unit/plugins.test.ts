import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { pluginCommand } from '../../src/cli/plugin.ts'
import { Report } from '../../src/compat/sources.ts'
import { Runtime } from '../../src/core/runtime.ts'
import { fetchPlugin, installed, readPlugin } from '../../src/hooks/plugins.ts'
import { textOf } from '../../src/core/types.ts'

let base: string
let src: string
const put = (f: string, s: string | object) => {
  mkdirSync(path.dirname(path.join(src, f)), { recursive: true })
  writeFileSync(path.join(src, f), typeof s === 'string' ? s : JSON.stringify(s))
}
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: src, encoding: 'utf8' }).trim()
let out = ''
const write = process.stdout.write
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'hx-plug-')))
  process.env.HESPERIX_HOME = path.join(base, 'home')
  src = path.join(base, 'src')
  put('.claude-plugin/plugin.json', { name: 'demo', version: '1.0.0', description: 'A demo', agents: './crew/helper.md', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo inline' }] }] }, lspServers: {} })
  put('skills/greet/SKILL.md', '---\nname: greet\ndescription: Greets people\n---\nRun ${CLAUDE_PLUGIN_ROOT}/scripts/x.sh for $ARGUMENTS')
  put('commands/ship.md', '---\ndescription: Ships it\n---\nShip $ARGUMENTS from ${CLAUDE_PLUGIN_ROOT}')
  put('crew/helper.md', '---\nname: helper\ndescription: Helps\n---\nYou help.')
  put('agents/ignored.md', '---\nname: ignored\ndescription: no\n---\nno')
  put('hooks/hooks.json', { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '"${CLAUDE_PLUGIN_ROOT}/scripts/x.sh"' }] }] } })
  put('.mcp.json', { mcpServers: { db: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.mjs'] } } })
  put('scripts/x.sh', 'echo x')
  out = ''
  process.stdout.write = ((s: string, cb?: unknown) => {
    out += s
    if (typeof cb === 'function') cb()
    return true
  }) as typeof process.stdout.write
})
afterEach(() => void (process.stdout.write = write))
const start = async () => {
  const cwd = path.join(base, 'work')
  mkdirSync(cwd, { recursive: true })
  const rt = new Runtime({ cwd, ask: null, emit() {} })
  await rt.prepare()
  return rt
}

it('lists everything first and installs nothing without consent', async () => {
  await expect(pluginCommand(['install', src])).rejects.toThrow(/--yes/)
  for (const s of ['demo 1.0.0 — A demo', 'demo:greet', 'demo:ship', 'demo:helper', '${CLAUDE_PLUGIN_ROOT}/scripts/x.sh', 'echo inline', 'plugin:demo:db', 'server.mjs', 'lspServers']) expect(out).toContain(s)
  expect(out).not.toContain('demo:ignored')
  expect(installed()).toEqual([])
  expect(readdirSync(path.join(base, 'home/.hesperix/plugins'))).toEqual([])
})

it('makes the parts available after installation and removes them again', async () => {
  expect(await pluginCommand(['install', src, '--yes'])).toBe(0)
  const p = installed()[0]!
  expect(p).toMatchObject({ name: 'demo', source: src, enabled: true })
  put('skills/greet/SKILL.md', 'changed later')
  const rt = await start()
  expect(rt.skills().map(s => s.name)).toContain('demo:greet')
  expect(rt.agentTypes().map(a => a.name)).toContain('demo:helper')
  expect(rt.eco!.hooks.filter(h => h.on).map(h => h.event).sort()).toEqual(['PreToolUse', 'Stop'])
  expect(rt.mcp!.servers.map(s => s.config.name)).toEqual(['plugin:demo:db'])
  expect(textOf((await rt.expand('/demo:ship v2'))!)).toBe(`Ship v2 from ${p.dir}`)
  expect(textOf((await rt.expand('/demo:greet Ann'))!)).toContain(`Run ${p.dir}/scripts/x.sh for Ann`)
  await rt.close()

  await pluginCommand(['disable', 'demo'])
  const off = await start()
  expect(off.skills().map(s => s.name)).not.toContain('demo:greet')
  await off.close()
  await pluginCommand(['remove', 'demo'])
  expect(existsSync(p.dir)).toBe(false)
  await expect(pluginCommand(['remove', '../x'])).rejects.toThrow()
})

it('pins git sources to a commit and picks plugins from a collection', async () => {
  execFileSync('git', ['init', '-q', '-b', 'main', src])
  git('add', '-A')
  git('commit', '-qm', 'one')
  const first = git('rev-parse', 'HEAD')
  put('.claude-plugin/plugin.json', { name: 'demo', version: '2.0.0' })
  git('commit', '-qam', 'two')
  const url = pathToFileURL(src).href
  await pluginCommand(['install', url, '--ref', first.slice(0, 10), '--yes'])
  expect(installed()[0]).toMatchObject({ commit: first, version: '1.0.0' })
  const old = installed()[0]!.dir
  expect(existsSync(path.join(old, '.git'))).toBe(false)
  await pluginCommand(['install', url, '--yes'])
  expect(installed()).toHaveLength(1)
  expect(installed()[0]).toMatchObject({ commit: git('rev-parse', 'HEAD'), version: '2.0.0' })
  expect(existsSync(old)).toBe(false)
  await expect(fetchPlugin(url, { ref: 'nope' })).rejects.toThrow(/nope/)
  await expect(fetchPlugin('ext::sh -c id')).rejects.toThrow()

  const many = path.join(base, 'many')
  src = many
  put('.claude-plugin/marketplace.json', { name: 'm', owner: { name: 'o' }, plugins: [{ name: 'one', source: './plugins/one' }, { name: 'far', source: { source: 'github', repo: 'a/b' } }, { name: 'bad', source: './../../x' }] })
  put('plugins/one/commands/hi.md', 'hi')
  await expect(fetchPlugin(many)).rejects.toThrow(/one, far|one、far/)
  await expect(fetchPlugin(many, { plugin: 'far' })).rejects.toThrow(/a\/b/)
  await expect(fetchPlugin(many, { plugin: 'bad' })).rejects.toThrow()
  await pluginCommand(['install', many, '--plugin', 'one', '--yes'])
  expect(installed().find(p => p.name === 'one')).toMatchObject({ sub: './plugins/one' })
})

it('refuses links and paths that leave the plugin', async () => {
  const secret = path.join(base, 'secret.txt')
  writeFileSync(secret, 'x')
  symlinkSync(secret, path.join(src, 'leak'))
  await expect(fetchPlugin(src)).rejects.toThrow(/leak/)
  const r = new Report()
  put('.claude-plugin/plugin.json', { name: 'demo', commands: ['../outside.md', './commands/'], mcpServers: './nope.json' })
  expect(readPlugin(src, r).commands).toHaveLength(1)
  expect(r.notes.map(n => n.text).join()).toMatch(/nope.*outside/)
  put('.claude-plugin/plugin.json', { name: '../evil' })
  expect(() => readPlugin(src, r)).toThrow(/evil/)
  expect(readFileSync(secret, 'utf8')).toBe('x')
})
