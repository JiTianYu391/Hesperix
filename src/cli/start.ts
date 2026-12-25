import { refKey } from '../core/config.ts'
import { L } from '../core/i18n.ts'
import type { Runtime } from '../core/runtime.ts'
import type { LoadedSession } from '../core/session.ts'
import type { Args } from './args.ts'
import { UsageError } from './args.ts'

/** Resolves --model: "provider/id", or a bare ID when only one provider offers it. */
export async function pickModel(rt: Runtime, name: string): Promise<{ provider: string; id: string }> {
  const eps = rt.endpoints()
  const slash = name.indexOf('/')
  const direct = slash > 0 && eps.find(e => e.id === name.slice(0, slash))
  if (direct) return { provider: direct.id, id: name.slice(slash + 1) }
  const hits: { provider: string; id: string }[] = []
  await Promise.all(
    eps.map(e =>
      rt.listModels(e).then(l => {
        if (l.models.some(m => m.id === name)) hits.push({ provider: e.id, id: name })
      }, () => {}),
    ),
  )
  if (hits.length === 1) return hits[0]!
  if (!hits.length) throw new UsageError(L(`没有找到模型 ${name}。请写成 供应商/模型，已配置的供应商：${eps.map(e => e.id).join('、') || '无'}`, `Model ${name} was not found. Write it as provider/model; configured providers: ${eps.map(e => e.id).join(', ') || 'none'}`))
  throw new UsageError(L(`多个供应商都有 ${name}，请写明：${hits.map(refKey).join('、')}`, `Several providers offer ${name}; say which: ${hits.map(refKey).join(', ')}`))
}

/** Applies --continue / --resume. */
export function pickSession(rt: Runtime, a: Args): LoadedSession | undefined {
  if (!a.continue && !a.resume) return undefined
  const all = rt.sessions()
  const s = a.resume ? all.find(x => x.id === a.resume || x.id.startsWith(a.resume!)) : all[0]
  if (!s) {
    if (a.resume) throw new UsageError(L(`没有找到会话 ${a.resume}`, `Session ${a.resume} was not found`))
    return undefined
  }
  return rt.resume(s.file)
}

/** Selects model and effort from flags, the resumed session or the settings, in that order. */
export async function startModel(rt: Runtime, a: Args, session?: LoadedSession): Promise<string[]> {
  const notices: string[] = []
  const ref = a.model ? await pickModel(rt, a.model) : (session?.model ?? rt.config.model)
  if (!ref) return notices
  // A model named on the command line is for this run only.
  const { notice } = await rt.selectModel(ref, { remember: false })
  if (notice) notices.push(notice)
  if (session && !a.effort && session.effort !== undefined && !a.model) rt.setEffort(session.effort ?? undefined, { remember: false })
  if (a.effort) {
    const info = rt.selected!.info.effort
    const ok = a.effort === 'off' ? info?.canDisable : info?.levels.includes(a.effort)
    if (!ok) throw new UsageError(L(`${rt.selected!.info.label} 没有 ${a.effort} 这一档。可用：${[...(info?.levels ?? []), ...(info?.canDisable ? ['off'] : [])].join('、') || '无'}`, `${rt.selected!.info.label} has no level "${a.effort}". Available: ${[...(info?.levels ?? []), ...(info?.canDisable ? ['off'] : [])].join(', ') || 'none'}`))
    rt.setEffort(a.effort, { remember: false })
  }
  if (a.supercode) rt.supercode = true
  return notices
}
