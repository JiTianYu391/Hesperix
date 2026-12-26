// Bundles the CLI into a few ES modules. Heavy parts (SDKs, MCP, ACP) stay in lazily loaded chunks.
import { build } from 'esbuild'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const dev = process.argv.includes('--dev')
const out = path.join(root, dev ? 'dist-dev' : 'dist')
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
await rm(out, { recursive: true, force: true })
await mkdir(out, { recursive: true })

const entry = { main: 'src/cli/main.ts' }
if (dev) for (const f of readdirSync(path.join(root, 'src/dev'))) entry[path.parse(f).name] = `src/dev/${f}`

const result = await build({
  absWorkingDir: root,
  entryPoints: entry,
  outdir: out,
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  minify: !dev,
  keepNames: !dev,
  sourcemap: dev ? 'inline' : false,
  metafile: true,
  chunkNames: 'chunks/[name]-[hash]',
  legalComments: 'none',
  external: ['@anthropic-ai/claude-agent-sdk', '@vscode/ripgrep', '@napi-rs/keyring'],
  define: { 'process.env.NODE_ENV': '"production"', __VERSION__: JSON.stringify(pkg.version) },
  // Bundled CommonJS packages still call require() for node builtins.
  banner: { js: "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);" },
  logLevel: 'warning',
})
await cp(path.join(root, 'src/providers/presets'), path.join(out, 'presets'), { recursive: true })

if (!dev) {
  const names = new Set()
  for (const f of Object.keys(result.metafile.inputs)) {
    const m = [...f.matchAll(/node_modules\/((?:@[^/]+\/)?[^/]+)\//g)].at(-1)
    if (m) names.add(f.slice(0, m.index + m[0].length - 1))
  }
  let text = 'Hesperix bundles the following packages.\n'
  for (const dir of [...names].sort()) {
    const p = JSON.parse(await readFile(path.join(root, dir, 'package.json'), 'utf8'))
    const file = readdirSync(path.join(root, dir)).find(f => /^licen[cs]e/i.test(f))
    text += `\n${'='.repeat(72)}\n${p.name}@${p.version} (${p.license})\n${'='.repeat(72)}\n${file && existsSync(path.join(root, dir, file)) ? await readFile(path.join(root, dir, file), 'utf8') : 'No license file in the package; see its repository.\n'}`
  }
  await writeFile(path.join(root, 'THIRD_PARTY_LICENSES.txt'), text)
}
