import { BRAND } from '../../brand.ts'
import { L } from '../../core/i18n.ts'
import { Attr } from '../buffer.ts'
import { truncateLine, type Line } from '../spans.ts'
import type { Theme } from '../theme.ts'

// Two square pixels per terminal cell. Keep both wings on the same 20-column grid.
const MOTH = [
  '      ▀▄    ▄▀      ',
  '▄▄▄▄▄▄▄▄████▄▄▄▄▄▄▄▄',
  '▀███  ████████  ███▀',
  '  ▀██████████████▀  ',
  '    ▀██▀ ██ ▀██▀    ',
  '         ██         ',
]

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
    if (width < 44) return side.filter(l => l.length).map(l => truncateLine(l, width))
    return MOTH.map((row, y) => [
      { text: ` ${row}   `, style: { fg: t.accent } },
      ...truncateLine(side[y]!, width - row.length - 4),
    ])
  }
}
