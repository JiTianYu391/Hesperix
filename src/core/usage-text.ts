import { hitRate, money } from './cache.ts'
import { L } from './i18n.ts'
import type { Runtime } from './runtime.ts'
import type { Usage } from './types.ts'

const n = (x: number): string => x.toLocaleString('en-US')
const pct = (x: number | undefined): string => (x === undefined ? L('厂商未提供', 'not reported') : `${Math.round(x * 100)}%`)
const cells = (u: Usage): string => {
  const read = u.cacheRead
  const write = u.cacheWrite ?? 0
  return `${read === undefined ? '—' : n(read)} | ${write ? n(write) : '—'} | ${read === undefined ? `${n(u.input)}` : n(Math.max(0, u.input - read - write))} | ${n(u.output)} | ${pct(hitRate(u))}`
}

/** What /usage shows, as Markdown. */
export function usageText(rt: Runtime): string {
  const { cache } = rt.agent
  const rows = [...rt.ledger.rows.values()]
  if (!rows.length) return L('还没有发过请求。', 'No requests have been sent yet.')
  const head = `${L('命中', 'cached')} | ${L('写入缓存', 'cache writes')} | ${L('未命中', 'not cached')} | ${L('输出', 'output')} | ${L('命中率', 'hit rate')}`
  const out = [
    `## ${L('用量', 'Usage')}`,
    `| ${L('模型', 'model')} | ${L('请求', 'requests')} | ${head} | ${L('花费（估算）', 'cost (estimate)')} |\n|---|--:|--:|--:|--:|--:|--:|--:|`,
    ...rows.map(r => `| ${r.provider}/${r.model} | ${r.requests} | ${cells(r.usage)} | ${r.cost === undefined ? L('价格未知', 'price unknown') : money(r.cost)} |`),
  ]
  const known = rows.filter(r => r.cost !== undefined)
  if (rows.length > 1 && known.length) out.push(`\n${L('合计', 'Total')}: **${money(known.reduce((a, r) => a + r.cost!, 0))}**${known.length < rows.length ? L('（不含价格未知的模型）', ' (without the models whose price is unknown)') : ''}`)
  const text = [out.slice(1).join('\n')]
  text.unshift(out[0]!)
  if (cache.newest) text.push(L(`这次对话：${cache.requests} 个请求，命中率 ${pct(hitRate(cache.total))}；最近一次 ${pct(hitRate(cache.newest))}。`, `This conversation: ${cache.requests} requests, hit rate ${pct(hitRate(cache.total))}; latest request ${pct(hitRate(cache.newest))}.`))
  if (cache.drop) text.push(L(`最近一次骤降：${cache.drop.text}（约 ${n(cache.drop.tokens)} tokens 重算）。`, `Latest sudden drop: ${cache.drop.text} (about ${n(cache.drop.tokens)} tokens computed again).`))
  text.push(L('从程序启动算起，含子 Agent 和压缩。token 数由厂商返回；花费按厂商公布价或 models.dev 的价格折算成美元，套餐和折扣不计，以账单为准。', 'Since the program started, with sub-agents and compaction. Token counts come from the vendor; the cost uses the published price or models.dev, in USD, without plans or discounts. Your bill is what counts.'))
  return text.join('\n\n')
}
