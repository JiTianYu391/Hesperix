// Packs the project, installs the tarball into an empty folder outside the repository and runs it there.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, statSync } from 'node:fs'
import http from 'node:http'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(path.join(os.tmpdir(), 'hx-pack-'))
const win = process.platform === 'win32'
const npm = (args, cwd) => execFileSync(win ? 'npm.cmd' : 'npm', args, { cwd, encoding: 'utf8', shell: win, stdio: ['ignore', 'pipe', 'inherit'] })
const fail = m => {
  console.error(`FAILED: ${m}`)
  process.exit(1)
}

// An array up to npm 11, an object keyed by package name from npm 12 on.
const [info] = Object.values(JSON.parse(npm(['pack', '--json', '--pack-destination', dir], root)))
const files = info.files.map(f => f.path)
console.log(`${info.filename}: ${files.length} files, ${(info.size / 1e6).toFixed(2)} MB packed, ${(info.unpackedSize / 1e6).toFixed(2)} MB unpacked`)
for (const f of ['bin/hesperix.js', 'dist/main.js', 'LICENSE', 'README.md', 'README.zh-CN.md', 'THIRD_PARTY_LICENSES.txt']) if (!files.includes(f)) fail(`${f} is missing from the package`)
const extra = files.filter(f => !/^(bin|dist)\/|^(LICENSE|README(\.zh-CN)?\.md|THIRD_PARTY_LICENSES\.txt|package\.json)$/.test(f))
if (extra.length) fail(`unexpected files: ${extra.join(', ')}`)

const app = path.join(dir, 'app')
mkdirSync(app)
writeFileSync(path.join(app, 'package.json'), '{"private":true}')
npm(['install', '--no-audit', '--no-fund', path.join(dir, info.filename)], app)
const bin = path.join(app, 'node_modules/.bin', win ? 'hesperix.cmd' : 'hesperix')
if (!existsSync(bin)) fail('no hesperix command was installed')
if (!win && !(statSync(bin).mode & 0o111)) fail('the command is not executable')
const run = (args, env = {}) => spawnSync(bin, args, { cwd: app, encoding: 'utf8', shell: win, env: { ...process.env, HESPERIX_HOME: path.join(dir, 'home'), ...env } })
const v = run(['--version'])
if (v.stdout.trim() !== info.version) fail(`--version printed ${v.stdout}${v.stderr}`)
if (!run(['--help']).stdout.includes('hesperix')) fail('--help')

// One full turn with a tool call, which also proves that the bundled ripgrep is found.
let n = 0
let sawMatch = false
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'm', context_length: 100000 }] }))
  let body = ''
  for await (const c of req) body += c
  if (n) sawMatch = body.includes('needle.txt')
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const ev = (delta, finish = null) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
  if (n++ === 0) {
    ev({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'grep', arguments: '{"pattern":"hay"}' } }] })
    ev({}, 'tool_calls')
  } else {
    ev({ content: 'smoke ok' })
    ev({}, 'stop')
  }
  res.end('data: [DONE]\n\n')
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
writeFileSync(path.join(app, 'needle.txt'), 'hay\n')
mkdirSync(path.join(dir, 'home/.hesperix'), { recursive: true })
writeFileSync(path.join(dir, 'home/.hesperix/config.json'), JSON.stringify({ providers: { t: { name: 'T', protocol: 'openai', baseURL: `http://127.0.0.1:${server.address().port}/v1` } }, model: { provider: 't', id: 'm' } }))
const out = await new Promise(r => {
  const env = { ...process.env, HESPERIX_HOME: path.join(dir, 'home'), NO_PROXY: '127.0.0.1' }
  const p = spawn(bin, ['-p', 'go'], { cwd: app, shell: win, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let s = ''
  p.stdout.on('data', d => (s += d))
  p.stderr.on('data', d => (s += d))
  p.on('close', () => r(s))
})
server.close()
if (!out.includes('smoke ok') || !sawMatch) fail(`print mode: ${out}`)
rmSync(dir, { recursive: true, force: true })
console.log('OK: installed from the tarball, ran --version, --help and one -p turn with grep')
