import { realpathSync } from 'node:fs'
import path from 'node:path'
import { BRAND } from '../brand.ts'
import { VERSION } from '../version.ts'
import { loadConfig } from './config.ts'
import { L } from './i18n.ts'
import { readJson, userDir, writeJson } from './paths.ts'

const DAY = 24 * 3600_000
const FILE = (): string => userDir('cache', 'update.json')

/** Compares release numbers; a pre-release comes before its release. */
export function newer(a: string, b: string): boolean {
  const split = (v: string) => {
    const [core = '', pre] = v.replace(/^v/, '').split('+')[0]!.split(/-(.*)/s)
    return { n: core.split('.').map(Number), pre }
  }
  const x = split(a)
  const y = split(b)
  for (let i = 0; i < 3; i++) {
    const d = (x.n[i] ?? 0) - (y.n[i] ?? 0)
    if (d) return d > 0
  }
  if (!x.pre || !y.pre) return !x.pre && !!y.pre
  return x.pre.localeCompare(y.pre, 'en', { numeric: true }) > 0
}

/** Asks the npm registry for the newest version. Sends nothing but the package name. */
export async function latest(): Promise<string | undefined> {
  const base = (process.env.npm_config_registry || 'https://registry.npmjs.org').replace(/\/+$/, '')
  const res = await fetch(`${base}/${BRAND.command}/latest`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) })
  if (res.status === 404) return undefined
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const v = ((await res.json()) as { version?: unknown }).version
  return typeof v === 'string' && /^\d+\.\d+\.\d+/.test(v) ? v : undefined
}

/** The command that upgrades this installation, judging by where it lives. */
export function upgradeCommand(file = process.argv[1] ?? ''): string {
  let at = file
  try {
    at = realpathSync(file)
  } catch {
    // Shown as npm below.
  }
  at = at.split(path.sep).join('/')
  if (!at.includes('/node_modules/')) return L('从源码运行：git pull && npm ci && npm run build', 'running from source: git pull && npm ci && npm run build')
  if (at.includes('/_npx/')) return `npx ${BRAND.command}@latest`
  if (/\/\.?pnpm\//.test(at)) return `pnpm add -g ${BRAND.command}@latest`
  return `npm install -g ${BRAND.command}@latest`
}

/** The quiet check when the interface starts: at most once a day, and not when switched off. */
export async function checkQuietly(now = Date.now()): Promise<string | undefined> {
  if (loadConfig().updateCheck === false || process.env.CI) return undefined
  try {
    let c = readJson<{ at: number; version?: string }>(FILE())
    if (!c || !(now - c.at < DAY)) {
      // Written first, so that a machine without network does not try on every start.
      writeJson(FILE(), { at: now, ...(c?.version ? { version: c.version } : {}) })
      const version = await latest()
      c = { at: now, ...(version ? { version } : {}) }
      writeJson(FILE(), c)
    }
    return c.version && newer(c.version, VERSION) ? L(`有新版本 ${c.version}（当前 ${VERSION}），输入 /upgrade 自动升级`, `Version ${c.version} is available (you have ${VERSION}). Run /upgrade to update`) : undefined
  } catch {
    return undefined
  }
}

export async function updateCommand(): Promise<number> {
  const say = (s: string) => void process.stdout.write(`${s}\n`)
  const v = await latest()
  if (!v) say(L(`当前版本 ${VERSION}。npm 上还没有发布 ${BRAND.command}。`, `You have ${VERSION}. ${BRAND.command} has not been published to npm yet.`))
  else if (newer(v, VERSION)) say(L(`有新版本 ${v}（当前 ${VERSION}）。升级：\n  ${upgradeCommand()}`, `Version ${v} is available (you have ${VERSION}). To upgrade:\n  ${upgradeCommand()}`))
  else say(L(`已是最新版本 ${VERSION}`, `${VERSION} is the newest version`))
  return 0
}
