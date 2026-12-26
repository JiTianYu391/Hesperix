import { execFile, spawnSync } from 'node:child_process'
import { mkdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { BRAND } from '../brand.ts'
import type { Args } from '../cli/args.ts'
import { VERSION } from '../version.ts'
import { L } from './i18n.ts'
import { userDir, writeJson } from './paths.ts'
import { latest, newer } from './update.ts'

const run = promisify(execFile)
const win = process.platform === 'win32'
const entry = (root: string) => path.join(root, 'node_modules', BRAND.npmPackage, 'bin', BRAND.command + '.js')

// Never read .npmrc or run lifecycle commands from the open project.
async function npm(args: string[]): Promise<string> {
  const cwd = userDir('cache', 'upgrade')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  try {
    const result = await run(win ? process.execPath : 'npm', win ? [cli, ...args] : args, { cwd, timeout: 180_000, windowsHide: true })
    return result.stdout.trim()
  } catch (e) {
    const err = e as { stderr?: string; code?: string; killed?: boolean }
    const reason = err.stderr?.match(/npm (?:error|ERR!) code ([A-Z0-9_]+)/)?.[1] ?? (err.killed ? 'timeout' : err.code)
    throw new Error(L('npm 更新失败', 'npm upgrade failed') + ' (' + (reason ?? 'unknown') + ')')
  }
}

export interface Upgrade {
  version: string
  install(): Promise<string>
}

export async function prepareUpgrade(file = process.argv[1]!): Promise<Upgrade | null> {
  const version = await latest()
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error(L('无法获取 npm 正式版本', 'No stable npm release found'))
  if (!newer(version, VERSION)) return null
  const spec = BRAND.npmPackage + '@' + version
  const prefix = await npm(['prefix', '-g'])
  const globalBin = entry(win ? prefix : path.join(prefix, 'lib'))
  let global = false
  try {
    global = realpathSync(globalBin) === realpathSync(file) && realpathSync(globalBin) === path.resolve(globalBin)
  } catch {
    // Source, npx and local installations get a private copy for the new process.
  }
  const privateDir = userDir('versions', version)
  const target = global ? globalBin : entry(privateDir)
  // Fetch while a turn is running. Replacing the active files must wait until idle:
  // a tool or provider may still need a lazy-loaded chunk of the current version.
  await npm(['cache', 'add', spec, '--prefer-online'])
  return {
    version,
    async install() {
      await npm(['install', ...(global ? ['-g'] : ['--no-save', '--package-lock=false']), '--prefix', global ? prefix : privateDir,
        '--no-fund', '--no-audit', '--prefer-offline', spec])
      const { stdout } = await run(process.execPath, [target, '--version'], { timeout: 15_000 })
      if (stdout.trim() !== version) throw new Error(L('新版本校验失败', 'Installed version did not match'))
      writeJson(userDir('cache', 'update.json'), { at: Date.now(), version })
      return target
    },
  }
}

export function restartArgs(a: Args, session: string, supercode: boolean, model?: string, effort?: string): string[] {
  // Never replay a positional prompt, --continue or the previous --resume.
  return [
    ...(a.cwd ? ['--cwd', a.cwd] : []),
    ...(session ? ['--resume', session] : []),
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
    ...(supercode ? ['--supercode'] : []),
    ...(a.mouse === false ? ['--no-mouse'] : []),
    ...(a.animation === false ? ['--no-animation'] : []),
    ...(a.mode ? ['--permission-mode', a.mode] : []),
    ...a.allow.map(rule => '--allow=' + rule),
  ]
}

export function restart(bin: string, args: string[]): number {
  if (!win && process.execve) process.execve(process.execPath, [process.execPath, bin, ...args], process.env)
  const child = spawnSync(process.execPath, [bin, ...args], { stdio: 'inherit' })
  if (child.error) throw child.error
  return child.status ?? 1
}
