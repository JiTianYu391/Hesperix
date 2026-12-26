import { parseArgs } from 'node:util'
import { BRAND } from '../brand.ts'
import { L } from '../core/i18n.ts'
import { MODES, type PermissionMode } from '../permission/engine.ts'

export class UsageError extends Error {}

export interface Args {
  prompt: string
  print: boolean
  output: 'text' | 'json' | 'stream-json'
  model?: string
  effort?: string
  supercode: boolean
  mouse?: false
  animation?: false
  mode?: PermissionMode
  allow: string[]
  continue: boolean
  /** Session ID, or '' to choose from a list. */
  resume?: string
  trustProject: boolean
  cwd?: string
}

export function parseCli(argv: string[]): Args {
  // --resume may stand alone, which parseArgs cannot express for a string option.
  const args = argv.flatMap((a, i) => (a === '--resume' && (!argv[i + 1] || argv[i + 1]!.startsWith('-')) ? ['--resume='] : [a]))
  let r
  try {
    r = parseArgs({
      args,
      allowPositionals: true,
      options: {
        print: { type: 'boolean', short: 'p' },
        output: { type: 'string', short: 'o' },
        model: { type: 'string', short: 'm' },
        effort: { type: 'string' },
        supercode: { type: 'boolean' },
        'no-mouse': { type: 'boolean' },
        'no-animation': { type: 'boolean' },
        'permission-mode': { type: 'string' },
        allow: { type: 'string', multiple: true },
        continue: { type: 'boolean', short: 'c' },
        resume: { type: 'string', short: 'r' },
        'trust-project': { type: 'boolean' },
        cwd: { type: 'string' },
      },
    })
  } catch (e) {
    throw new UsageError((e as Error).message)
  }
  const v = r.values
  const output = v.output ?? 'text'
  if (output !== 'text' && output !== 'json' && output !== 'stream-json') throw new UsageError(L('--output 只能是 text、json 或 stream-json', '--output must be text, json or stream-json'))
  if (v['permission-mode'] && !MODES.includes(v['permission-mode'] as PermissionMode)) throw new UsageError(L(`--permission-mode 只能是 ${MODES.join('、')}`, `--permission-mode must be one of ${MODES.join(', ')}`))
  if (v.output && !v.print) throw new UsageError(L('--output 需要和 -p 一起用', '--output needs -p'))
  return {
    prompt: r.positionals.join(' '),
    print: !!v.print,
    output,
    supercode: !!v.supercode || v.effort === BRAND.mode.name,
    allow: v.allow ?? [],
    continue: !!v.continue,
    trustProject: !!v['trust-project'],
    ...(v.model ? { model: v.model } : {}),
    ...(v.effort && v.effort !== BRAND.mode.name ? { effort: v.effort } : {}),
    ...(v['no-mouse'] ? { mouse: false as const } : {}),
    ...(v['no-animation'] ? { animation: false as const } : {}),
    ...(v['permission-mode'] ? { mode: v['permission-mode'] as PermissionMode } : {}),
    ...(v.resume !== undefined ? { resume: v.resume } : {}),
    ...(v.cwd ? { cwd: v.cwd } : {}),
  }
}

export const helpText = (): string => {
  const c = BRAND.command
  return L(
    `用法
  ${c} [任务]                 打开界面，可带初始任务
  ${c} -p "任务"              不打开界面，直接输出结果；可用管道传入内容
  ${c} provider add|list|test|remove
  ${c} mcp add|list|remove|import
  ${c} plugin install|list|remove|enable|disable
  ${c} doctor                 列出加载了哪些配置
  ${c} acp                    供编辑器调用（Agent Client Protocol）
  ${c} update                 检查新版本

选项
  -m, --model <供应商/模型>    本次使用的模型
      --effort <档位>          思考强度；写 supercode 等于 --supercode
      --supercode             开启多 Agent 编排
      --permission-mode <m>   plan | default | accept-edits | bypass
      --allow <规则>           额外放行，如 --allow "Bash(npm test *)"，可重复
  -c, --continue              继续本项目最近一次会话
  -r, --resume [ID]           选择或指定要恢复的会话
  -o, --output <格式>          配合 -p：text | json | stream-json
      --trust-project         配合 -p：信任项目里的 MCP、hooks 和放行规则
      --no-mouse              不接管鼠标
      --no-animation          关闭动画
      --cwd <目录>             在指定目录工作
  -v, --version  -h, --help

退出码（-p）：0 完成 · 1 出错 · 2 用法或配置有误 · 3 没有完成（被拒绝或到达上限） · 130 中断`,
    `Usage
  ${c} [task]                 open the interface, optionally with a first task
  ${c} -p "task"              print the result without an interface; input can be piped in
  ${c} provider add|list|test|remove
  ${c} mcp add|list|remove|import
  ${c} plugin install|list|remove|enable|disable
  ${c} doctor                 show which configuration was loaded
  ${c} acp                    serve an editor (Agent Client Protocol)
  ${c} update                 check for a new version

Options
  -m, --model <provider/model>  model for this run
      --effort <level>        thinking effort; "supercode" is the same as --supercode
      --supercode             orchestrate several agents
      --permission-mode <m>   plan | default | accept-edits | bypass
      --allow <rule>          allow more, e.g. --allow "Bash(npm test *)"; repeatable
  -c, --continue              continue the latest session of this project
  -r, --resume [ID]           choose or name a session to resume
  -o, --output <format>       with -p: text | json | stream-json
      --trust-project         with -p: trust the project's MCP servers, hooks and allow rules
      --no-mouse              leave the mouse to the terminal
      --no-animation          switch animations off
      --cwd <dir>             work in another directory
  -v, --version  -h, --help

Exit codes (-p): 0 done · 1 error · 2 wrong usage or configuration · 3 not finished (declined or limit reached) · 130 interrupted`,
  )
}
