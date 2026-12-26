import { BRAND } from '../../brand.ts'
import { L } from '../../core/i18n.ts'
import { Attr } from '../buffer.ts'
import { gradient } from '../color.ts'
import type { Line } from '../spans.ts'
import type { Theme } from '../theme.ts'

// The evening sun: a disc sinking behind a horizon line, with its reflection below.
const ART = ['      ▂▄▆▇▇▆▄▂      ', '    ▗██████████▖    ', '   ▗████████████▖   ', '━━━━━━━━━━━━━━━━━━━━', '     ▀▀▀▀▀▀▀▀▀▀     ', '        ▔▔▔▔        ']

export function logo(o: { version: string; cwd: string }) {
  return (width: number, t: Theme): Line[] => {
    const side: Line[] = [
      [],
      [{ text: BRAND.name, style: { fg: t.text, attrs: Attr.bold } }, { text: `  ${o.version}`, style: { fg: t.faint } }],
      [{ text: o.cwd, style: { fg: t.muted } }],
      [],
      [{ text: L('输入任务开始 · / 命令 · @ 文件 · Shift+Tab 权限模式', 'Type a task · / commands · @ files · Shift+Tab permission mode'), style: { fg: t.muted } }],
      [],
    ]
    if (width < 44) return side.filter(l => l.length)
    return ART.map((row, y): Line => {
      const cells = [...row].map((ch, x) => {
        const c = y === 3 ? gradient([t.sunset[4]!, t.sunset[2]!, t.sunset[0]!, t.sunset[2]!, t.sunset[4]!], x / 19) : y < 3 ? gradient(t.sunset, (y + 0.4) / 3.4) : gradient([t.sunset[3]!, t.sunset[4]!], y - 4)
        return { text: ch, style: { fg: c } }
      })
      return [{ text: ' ' }, ...cells, { text: '   ' }, ...side[y]!]
    })
  }
}
