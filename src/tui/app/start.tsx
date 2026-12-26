import { BRAND } from '../../brand.ts'
import type { Args } from '../../cli/args.ts'
import { pickSession, startModel } from '../../cli/start.ts'
import { L } from '../../core/i18n.ts'
import { ModelGone } from '../../core/runtime.ts'
import { loadConfig } from '../../core/config.ts'
import { Screen } from '../screen.ts'
import { monochrome } from '../selection.ts'
import { Terminal } from '../terminal.ts'
import { App } from './app.tsx'
import { builtinCommands, resumeSession } from './commands.ts'
import { askItem, askTrust } from './trust.ts'
import { UI } from './ui.ts'
import { chooseModel, firstRun } from './wizard.ts'

/** Runs the interface until the user leaves. Returns the exit code. */
export async function startTui(a: Args): Promise<number> {
  const cfg = loadConfig()
  const term = new Terminal({ mouse: a.mouse ?? cfg.mouse ?? true })
  monochrome.on = term.depth === 'none'
  let restartBin: string | undefined
  let crash: unknown
  let leave: (code: number) => void = () => {}
  const finished = new Promise<number>(r => {
    leave = r
  })
  const screen = new Screen(term, e => {
    crash = e
    leave(1)
  })
  const ui = new UI(screen, {
    cwd: a.cwd ?? process.cwd(),
    allow: a.allow,
    mouse: term.mouse,
    animation: (a.animation ?? cfg.animation ?? true) && !process.env.NO_COLOR,
    onExit: code => leave(code),
    onRestart: bin => {
      restartBin = bin
      leave(0)
    },
    ...(a.mode ? { mode: a.mode } : {}),
  })
  ui.builtins = builtinCommands(ui)
  screen.start(<App ui={ui} />)
  const idle = setInterval(() => {
    if (ui.transcript.measureSlice(6)) screen.requestFrame(50)
  }, 40)
  idle.unref()

  const begin = async () => {
    await ui.rt.prepare({ trustProject: a.trustProject, confirm: { trust: (root, items, rules) => askTrust(ui, root, items, rules), item: i => askItem(ui, i) } })
    if (ui.rt.mcp) ui.rt.mcp.onChange = () => ui.refreshLists()
    ui.ready = true
    void import('../../core/update.ts').then(u => u.checkQuietly()).then(t => t && ui.notice('info', t))
    const errors = ui.rt.eco!.report.notes.filter(n => n.level === 'error').length
    if (errors) ui.notice('warn', L(`有 ${errors} 处配置无法加载，用 /doctor 查看`, `${errors} configuration entries could not be loaded; see /doctor`))
    const session = pickSession(ui.rt, a)
    if (session) ui.showSession(session)
    try {
      for (const n of await startModel(ui.rt, a, session)) ui.notice('info', n)
    } catch (e) {
      ui.notice('warn', (e as Error).message)
      if (e instanceof ModelGone) await chooseModel(ui)
    }
    if (!ui.rt.selected) await firstRun(ui)
    if (a.supercode && ui.rt.supercode) ui.glow.enable(ui.now)
    if (a.resume === '') await resumeSession(ui)
    ui.bump()
    if (a.prompt.trim()) {
      if (ui.rt.selected) await ui.turn(await ui.rt.message(a.prompt))
      else ui.editor.set(a.prompt)
    }
  }
  begin().catch(e => {
    ui.ready = true
    ui.notice('error', (e as Error).message)
  })

  const code = await finished
  clearInterval(idle)
  ui.interrupt()
  const id = ui.rt.agent.messages.length ? ui.rt.store.id : ''
  screen.stop()
  await Promise.race([ui.rt.close(), new Promise(r => setTimeout(r, 1500))])
  if (crash) throw crash
  if (restartBin) {
    const { restart, restartArgs } = await import('../../core/upgrade.ts')
    const ref = ui.rt.selected?.ref
    return restart(restartBin, restartArgs(a, id, ui.rt.supercode, ref && ref.provider + '/' + ref.id, ui.rt.effort))
  }
  if (id) process.stdout.write(`${L('继续这次会话', 'Resume this session')}: ${BRAND.command} --resume ${id.slice(0, 8)}\n`)
  return code
}
