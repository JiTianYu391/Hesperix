import { L } from '../../core/i18n.ts'
import type { TrustItem } from '../../core/runtime.ts'
import type { UI } from './ui.ts'

const kindName = (i: TrustItem) => (i.kind === 'mcp' ? L('MCP 服务器', 'MCP server') : 'Hook')

export const askTrust = (ui: UI, root: string, items: TrustItem[], rules: string[]): Promise<boolean> =>
  ui.question({
    heading: L('是否信任这个目录？', 'Do you trust this directory?'),
    title: root,
    note: L('模型会读取这里的文件，并在你允许后修改文件、运行命令。只信任你了解来源的项目。', 'The model reads files here and, with your permission, changes them and runs commands. Only trust projects whose origin you know.'),
    detail: items.length || rules.length
      ? [
          L('这个项目自带以下内容。信任后，每一项第一次运行前还会单独确认：', 'This project brings the following. After you trust it, each entry is confirmed once more before it first runs:'),
          ...items.map(i => `\n${kindName(i)} ${i.name}\n${i.detail.replace(/^/gm, '  ')}`),
          ...(rules.length ? [`\n${L('不再询问就放行的规则（信任后立即生效）', 'Rules that allow without asking (in effect as soon as you trust it)')}\n${rules.map(r => `  ${r}`).join('\n')}`] : []),
        ].join('\n')
      : L('这个项目没有自带 MCP 服务器、hooks 或放行规则。', 'This project brings no MCP servers, hooks or allow rules.'),
    yes: L('信任', 'Trust it'),
    no: L('不信任，只在受限状态下打开', 'Do not trust it; open it restricted'),
  })
export const askItem = (ui: UI, i: TrustItem): Promise<boolean> =>
  ui.question({
    heading: L(`是否运行这个 ${kindName(i)}？`, `Run this ${kindName(i)}?`),
    title: i.name,
    note: L(`来自 ${i.source}。它会以你的身份运行；内容变化后会重新询问。`, `From ${i.source}. It runs with your rights; you are asked again when it changes.`),
    detail: i.detail,
    yes: L('允许', 'Allow'),
    no: L('不允许', 'Do not allow'),
  })
