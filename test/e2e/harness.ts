import { afterEach, beforeEach } from 'vitest'
import { BIN, type Sandbox, sandbox } from '../helpers/cli.ts'
import { type FakeProvider, startFake } from '../helpers/fake-provider.ts'
import { type Pty, startPty } from './pty.ts'

// Shared by the interface tests, which are spread over files so that they run side by side.
const LEVELS = [{ id: 'fake-large', context_length: 200_000, effort: { supported_levels: ['low', 'medium', 'high', 'max'], default_level: 'medium' } }, { id: 'fake-mini', context_length: 8000 }, { id: 'embed-1-embedding' }]
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
export let fake: FakeProvider
export let s: Sandbox
export let p: Pty
export const use = (x: Sandbox): void => void (s = x)
export const launch = (env: Record<string, string | undefined>, cols: number, rows: number, args: string[] = []): void => void (p = startPty([BIN, ...args], { cwd: s.repo, env, cols, rows }))
export const open = async (args: string[] = [], o: { env?: Record<string, string | undefined>; cols?: number; rows?: number } = {}) => {
  launch({ ...s.env, SSH_TTY: '/dev/pts/9', ...o.env }, o.cols ?? 100, o.rows ?? 34, args)
  await p.waitFor('Fake Large')
}
export const say = async (t: string) => {
  p.write(t)
  await p.waitFor(t.slice(0, 20))
  p.write('\r')
}
export function setup(): void {
  beforeEach(async () => {
    fake = await startFake([], LEVELS)
    s = sandbox(fake.url)
  })
  afterEach(async () => {
    p?.kill('SIGKILL')
    await fake.close()
  })
}
