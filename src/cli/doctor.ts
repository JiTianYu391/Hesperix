import { doctorText } from '../compat/doctor.ts'
import { Runtime } from '../core/runtime.ts'

export async function doctorCommand(): Promise<number> {
  const rt = new Runtime({ cwd: process.cwd(), ask: null, emit() {} })
  await rt.prepare()
  const ref = rt.config.model
  if (ref) await rt.selectModel(ref, { remember: false }).catch(() => {})
  await rt.mcp?.settled(10_000)
  process.stdout.write(`${doctorText(rt)}\n`)
  await rt.close()
  return rt.eco!.report.notes.some(n => n.level === 'error') ? 1 : 0
}
