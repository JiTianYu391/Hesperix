import { mkdtempSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { updateConfig } from '../../src/core/config.ts'
import { checkQuietly, newer, upgradeCommand } from '../../src/core/update.ts'

let hits: string[]
let status: number
let server: http.Server
const env = { ...process.env }
beforeEach(async () => {
  process.env.HESPERIX_HOME = mkdtempSync(path.join(os.tmpdir(), 'hx-up-'))
  hits = []
  status = 200
  server = http.createServer((q, r) => {
    hits.push(`${q.method} ${q.url}`)
    r.writeHead(status).end('{"version":"99.0.0"}')
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  process.env.npm_config_registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  delete process.env.CI
})
afterEach(() => {
  server.close()
  process.env = { ...env }
})

it('compares versions', () => {
  expect(newer('0.2.0', '0.1.9')).toBe(true)
  expect(newer('0.10.0', '0.9.0')).toBe(true)
  expect(newer('0.1.0', '0.1.0')).toBe(false)
  expect(newer('0.1.0', '0.1.0-beta.2')).toBe(true)
  expect(newer('0.1.0-beta.10', '0.1.0-beta.2')).toBe(true)
  expect(newer('0.1.0-beta.1', '0.1.0')).toBe(false)
})
it('asks once a day, stays silent when it fails or is switched off', async () => {
  expect(await checkQuietly(1e12)).toContain('99.0.0')
  expect(await checkQuietly(1e12 + 3600_000)).toContain('99.0.0')
  expect(hits).toEqual(['GET /hesperix/latest'])
  status = 500
  expect(await checkQuietly(1e12 + 25 * 3600_000)).toBeUndefined()
  await checkQuietly(1e12 + 26 * 3600_000)
  expect(hits).toHaveLength(2)
  updateConfig(c => void (c.updateCheck = false))
  expect(await checkQuietly(2e12)).toBeUndefined()
  expect(hits).toHaveLength(2)
})
it('names the command that fits the installation', () => {
  expect(upgradeCommand('/usr/lib/node_modules/hesperix/bin/hesperix.js')).toBe('npm install -g hesperix@latest')
  expect(upgradeCommand('/home/a/.local/share/pnpm/global/5/node_modules/.pnpm/hesperix@0.1.0/node_modules/hesperix/bin/hesperix.js')).toBe('pnpm add -g hesperix@latest')
  expect(upgradeCommand('/home/a/.npm/_npx/1/node_modules/hesperix/bin/hesperix.js')).toBe('npx hesperix@latest')
  expect(upgradeCommand('/src/hesperix/bin/hesperix.js')).toContain('git pull')
})
