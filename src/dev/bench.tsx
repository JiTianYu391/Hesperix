/** Latency with a 5000-message conversation. Run: npm run bench */
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { ReadStream, WriteStream } from 'node:tty'

const home = mkdtempSync(path.join(os.tmpdir(), 'hx-bench-'))
process.env.HESPERIX_HOME = home
const { App } = await import('../tui/app/app.tsx')
const { make } = await import('../tui/app/entries.ts')
const { UI } = await import('../tui/app/ui.ts')
const { Screen } = await import('../tui/screen.ts')
const { Terminal } = await import('../tui/terminal.ts')
const { loadHighlighter } = await import('../tui/highlight.ts')
await loadHighlighter()

const N = Number(process.argv[2] ?? 5000)
const [cols, rows] = [160, 50]
let bytes = 0
const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} }) as unknown as ReadStream
const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: cols, rows }) as unknown as WriteStream & PassThrough
stdout.on('data', (d: Buffer) => (bytes += d.length))
const screen = new Screen(new Terminal({ stdin, stdout, depth: 'truecolor' }), e => {
  throw e
})
const ui = new UI(screen, { cwd: home, animation: true, mouse: true, onExit() {}, onRestart() {} })
screen.start(<App ui={ui} />)

// Lets the fake terminal swallow the frame; otherwise back-pressure skips the next one.
const tick = () => new Promise(r => setImmediate(r))
await tick()
const code = '```ts\nexport const f = (a: number) => a + 1 // 注释\nconst xs = [1, 2, 3].map(f)\n```'
const t0 = performance.now()
ui.transcript.replace(Array.from({ length: N }, (_, i) => (i % 3 === 0 ? make.user(`第 ${i} 个问题：为什么会这样？`) : make.text(`## 回答 ${i}\n\n一段**中英混排** text with \`code\`, long enough to wrap around the edge of the terminal at least once or twice in a row, 再加一些中文内容让它更长一些。\n\n${i % 2 ? code : '- one\n- two\n- three'}`))))
const frame = () => {
  const t = performance.now()
  screen.renderNow()
  return performance.now() - t
}
const first = frame()
const open = performance.now() - t0
await tick()
const rowsOut: Record<string, object> = {}
const measure = async (name: string, n: number, f: (i: number) => void) => {
  const ms: number[] = []
  const b = bytes
  for (let i = 0; i < n; i++) {
    const t = performance.now()
    f(i)
    screen.renderNow()
    ms.push(performance.now() - t)
    await tick()
  }
  ms.sort((a, b) => a - b)
  const at = (p: number) => Number(ms[Math.min(n - 1, Math.floor(n * p))]!.toFixed(2))
  rowsOut[name] = { 'p50 ms': at(0.5), 'p95 ms': at(0.95), 'max ms': at(1), 'KB/frame': Number(((bytes - b) / n / 1024).toFixed(1)) }
}
const wheel = (up: boolean) => stdin.emit('data', Buffer.from(`\x1b[<${up ? 64 : 65};20;10M`))
await measure('typing a character', 300, () => stdin.emit('data', Buffer.from('a')))
await measure('wheel up', 500, () => wheel(true))
await measure('wheel down', 300, () => wheel(false))
await measure('jump by scrollbar', 60, i => ui.transcript.toFraction((i * 37 % 60) / 60))
ui.transcript.toBottom()
const live = ui.transcript.push(make.text('', true)) as { text: string } & Parameters<typeof ui.transcript.touch>[0]
await measure('streaming a delta', 400, i => {
  live.text += i % 25 === 24 ? '\n\n' : 'word 字 '
  ui.transcript.touch(live)
})
let idle = performance.now()
let slices = 0
while (ui.transcript.measureSlice(6)) slices++
idle = performance.now() - idle
screen.stop()
if (screen.stats.dropped > 5) throw new Error(`${screen.stats.dropped} frames were skipped; the numbers mean nothing`)
const result = `${N} messages, ${cols}x${rows}, Node ${process.version}, ${os.cpus()[0]?.model ?? 'unknown CPU'}\nopen: ${open.toFixed(0)} ms (first frame ${first.toFixed(1)} ms); background measuring: ${slices} slices, ${idle.toFixed(0)} ms; heap ${(process.memoryUsage().heapUsed / 1e6).toFixed(0)} MB`
console.log(result)
console.table(rowsOut)
rmSync(home, { recursive: true, force: true })
process.exit(0)
