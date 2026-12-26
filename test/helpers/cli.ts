import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const BIN = path.join(import.meta.dirname, '../../bin/hesperix.js')
export interface Sandbox {
  home: string
  repo: string
  env: Record<string, string | undefined>
}
/** A throwaway home and project, set up for the given fake server. */
export function sandbox(url?: string, config: object = {}, o: { trusted?: boolean } = {}): Sandbox {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'hx-e2e-')))
  const home = path.join(base, 'home')
  const repo = path.join(base, 'repo')
  mkdirSync(path.join(home, '.hesperix'), { recursive: true })
  mkdirSync(path.join(repo, '.git'), { recursive: true })
  if (url) {
    writeFileSync(path.join(home, '.hesperix/config.json'), JSON.stringify({ providers: { fake: { name: 'Fake', protocol: 'openai', baseURL: `${url}/v1` } }, model: { provider: 'fake', id: 'fake-large' }, updateCheck: false, ...config }))
    writeFileSync(path.join(home, '.hesperix/credentials.json'), JSON.stringify({ fake: 'sk-test-key-123456' }), { mode: 0o600 })
  }
  if (o.trusted !== false) {
    const id = `${path.basename(repo)}-${createHash('sha256').update(repo).digest('hex').slice(0, 12)}`
    mkdirSync(path.join(home, '.hesperix/projects', id), { recursive: true })
    writeFileSync(path.join(home, '.hesperix/projects', id, 'trust.json'), '{"trusted":true}')
  }
  return { home, repo, env: { HESPERIX_HOME: home, HESPERIX_NO_KEYRING: '1', HESPERIX_MODELS_DEV_URL: url ? `${url}/none` : 'http://127.0.0.1:1/', HESPERIX_RETRY_BASE_MS: '10', LANG: 'en_US.UTF-8', LC_ALL: undefined, LC_MESSAGES: undefined, HTTPS_PROXY: undefined, https_proxy: undefined, HTTP_PROXY: undefined, http_proxy: undefined } }
}
export function cli(args: string[], s: Sandbox, stdin = '', env: Record<string, string | undefined> = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [BIN, ...args], { cwd: s.repo, env: { ...process.env, ...s.env, ...env } as NodeJS.ProcessEnv })
    let out = ''
    let err = ''
    p.stdout.on('data', d => (out += d))
    p.stderr.on('data', d => (err += d))
    p.on('close', code => resolve({ code, out, err }))
    p.stdin.end(stdin)
  })
}
