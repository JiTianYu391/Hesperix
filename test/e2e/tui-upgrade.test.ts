import { createServer } from 'node:http'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { expect, it } from 'vitest'
import { BIN } from '../helpers/cli.ts'
import { fake, open, p, s, setup } from './harness.ts'

setup()

it.skipIf(process.platform === 'win32')('downloads during a turn, waits for the draft, restarts and resumes without replaying the initial prompt', async () => {
  const registry = createServer((_q, res) => res.end('{"version":"99.0.0"}'))
  await new Promise<void>(done => registry.listen(0, '127.0.0.1', done))
  const marker = path.join(s.home, 'restart-args')
  const bin = `
    if (process.argv.includes('--version')) console.log('99.0.0')
    else {
      require('fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)))
      import(${JSON.stringify(BIN)})
    }
  `
  writeFileSync(path.join(s.home, 'npm'), `#!/usr/bin/env node
    const fs = require('fs'), path = require('path')
    const args = process.argv.slice(2)
    if (args[0] === 'prefix') console.log(__dirname)
    if (args[0] === 'install') {
      const root = args[args.indexOf('--prefix') + 1]
      if (!root.startsWith(__dirname) || args.includes('-g') || !args.includes('hesperix@99.0.0')) process.exit(1)
      const dir = path.join(root, 'node_modules/hesperix/bin')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'hesperix.js'), ${JSON.stringify(bin)})
    }
  `, { mode: 0o700 })
  const turn = Promise.withResolvers<void>()
  fake.script = async () => { await turn.promise; return { text: 'preserved answer' } }
  try {
    await open(['original prompt'], { env: { PATH: s.home + path.delimiter + process.env.PATH, npm_config_registry: 'http://127.0.0.1:' + (registry.address() as AddressInfo).port } })
    await p.waitFor(() => fake.requests.length === 1)
    p.write('/upgrade\r')
    await p.waitFor('Downloaded.')
    p.write('draft message')
    await p.waitFor('draft message')
    turn.resolve()
    await p.waitFor('preserved answer')
    expect(existsSync(marker)).toBe(false)
    p.write('\x03')
    await p.waitFor(() => existsSync(marker))
    await p.waitFor(() => p.screen().includes('preserved answer') && !p.screen().includes('draft message') && p.screen().includes('Describe a task'))
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toContain('--resume')
    expect(readFileSync(marker, 'utf8')).not.toContain('original prompt')
    expect(fake.requests).toHaveLength(1)
    p.write('/exit\r')
    expect((await p.exit).exitCode).toBe(0)
  } finally {
    turn.resolve()
    registry.close()
  }
})
