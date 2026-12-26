import { hitRate, money } from './cache.ts'
import { L } from './i18n.ts'
import type { Runtime } from './runtime.ts'

const n = (x: number): string => x.toLocaleString('en-US')
const pct = (x: number | undefined): string => x === undefined ? L('未提供', 'not reported') : Math.round(x * 100) + '%'

/** Short groups wrap independently on narrow terminals. */
export function usageText(rt: Runtime): string {
  const { cache } = rt.agent
  const rows = [...rt.ledger.rows.values()]
  if (!rows.length) return L('暂无用量，等待请求完成。', 'No requests have been sent yet.')
  const out: string[] = []
  if (cache.newest) {
    const rate = pct(hitRate(cache.total))
    const last = pct(hitRate(cache.newest))
    out.push(L(`**会话缓存命中率 ${rate}**  ·  最近一次 ${last}  ·  ${cache.requests} 次请求`,
      `**Conversation cache hits ${rate}**  ·  Latest ${last}  ·  ${cache.requests} requests`))
  }
  const known = rows.filter(r => r.cost !== undefined)
  const cost = money(known.reduce((a, r) => a + r.cost!, 0))
  const estimate = known.length === rows.length ? L('预估', 'estimated') : L('已知价格部分', 'priced models only')
  out.push(L('本次启动以来，含子 Agent 和压缩', 'Since launch, including sub-agents and compaction') + (known.length ? `  ·  ${estimate} **${cost}**` : ''))
  for (const r of rows) {
    const { input, output, cacheRead, cacheWrite } = r.usage
    const model = (r.provider + '/' + r.model).replaceAll('`', '')
    const details = [
      L(`输入 ${n(input)}`, `Input ${n(input)}`),
      L(`输出 ${n(output)}`, `Output ${n(output)}`),
      ...(cacheRead === undefined ? [L('未提供缓存数据', 'Cache not reported')] : [
        L(`命中 ${n(cacheRead)}`, `Cached ${n(cacheRead)}`) + ' (' + pct(hitRate(r.usage)) + ')',
        L('未命中 ', 'Uncached ') + n(Math.max(0, input - cacheRead - (cacheWrite ?? 0))),
      ]),
      ...(cacheWrite ? [L('写入 ', 'Writes ') + n(cacheWrite)] : []),
    ]
    const bill = r.cost === undefined ? L('未计价', 'unpriced') : money(r.cost)
    out.push('`' + model + '`  ·  ' + L(`${r.requests} 次请求`, `${r.requests} requests`) + '  ·  ' + bill + '  \n' + details.join('  ·  '))
  }
  if (cache.drop) out.push(L(`最近一次骤降：${cache.drop.text}（约 ${n(cache.drop.tokens)} tokens 重算）。`, `Latest sudden drop: ${cache.drop.text} (about ${n(cache.drop.tokens)} tokens computed again).`))
  return out.join('\n\n')
}
