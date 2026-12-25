/** Phase-1 proof: cell buffer, mouse and ripple coexisting. Run: npm run demo */
import { useState } from 'react'
import { ripple, RIPPLE_MS } from '../tui/animation.ts'
import { Attr } from '../tui/buffer.ts'
import { Box, Canvas, Text } from '../tui/node.ts'
import { Screen } from '../tui/screen.ts'
import { Terminal } from '../tui/terminal.ts'

const screen = new Screen(new Terminal(), e => {
  throw e
})
const lines = Array.from({ length: 200 }, (_, i) => `${i + 1}. 夕阳沉入地平线 🌇 the quick brown fox 全角ＡＢＣ`)

function App() {
  const [text, setText] = useState('')
  const [scroll, setScroll] = useState(0)
  const [hover, setHover] = useState(false)
  const [clicks, setClicks] = useState(0)
  screen.onKey = e => {
    if (e.ctrl && e.name === 'c') {
      screen.stop()
      process.exit(0)
    }
    if (e.ctrl && e.name === 'x') throw new Error('demo crash')
    if (e.name === 'backspace') setText(t => t.slice(0, -1))
    else if (e.name === 'enter') screen.addEffect((b, t, th) => ripple(b, t, { x: 4, y: b.height - 2 }, th), RIPPLE_MS)
    else if (e.text) setText(t => t + e.text)
  }
  return (
    <Box direction="column" width="100%" height="100%">
      <Canvas
        grow={1}
        onWheel={e => setScroll(s => Math.max(0, Math.min(lines.length - 5, s + e.input.delta * 3)))}
        paint={c => {
          for (let i = 0; i < c.rect.h; i++) c.buf.text(c.rect.x, c.rect.y + i, lines[i + scroll] ?? '', { fg: c.theme.text }, c.clip)
          c.selectable({ id: 'log', rect: c.rect, scroll, row: r => (lines[r] === undefined ? null : [{ text: lines[r]! }]) })
        }}
      />
      <Box direction="row" height={1} gap={2}>
        <Text
          spans={{ text: `[ 点我 ${clicks} ]`, style: { attrs: Attr.bold, bg: hover ? screen.theme.hover : 0 } }}
          onHover={setHover}
          onClick={e => {
            setClicks(n => n + 1)
            screen.addEffect((b, t, th) => ripple(b, t, { x: e.input.x, y: e.input.y }, th), RIPPLE_MS)
          }}
        />
        <Text spans="Enter: 波纹 · Ctrl+C: 退出" />
      </Box>
      <Box border={screen.theme.border} height={3}>
        <Canvas grow={1} paint={c => c.setCursor(c.buf.text(c.rect.x, c.rect.y, `> ${text}`, { fg: c.theme.text }, c.clip), c.rect.y)} />
      </Box>
    </Box>
  )
}
screen.start(<App />)
