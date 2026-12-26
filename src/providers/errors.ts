import { L } from '../core/i18n.ts'

export type ErrorKind = 'auth' | 'balance' | 'network' | 'address' | 'rate_limit' | 'server' | 'context' | 'not_found' | 'bad_request' | 'interrupted' | 'aborted'

export class ProviderError extends Error {
  readonly kind: ErrorKind
  readonly status: number | undefined
  readonly retryAfterMs: number | undefined
  constructor(kind: ErrorKind, message: string, status?: number, retryAfterMs?: number) {
    super(message)
    this.name = 'ProviderError'
    this.kind = kind
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
  get retryable(): boolean {
    return this.kind === 'rate_limit' || this.kind === 'server' || this.kind === 'network' || this.kind === 'interrupted'
  }
}

const NET = /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR|CERT|certificate|socket|fetch failed|terminated|Connection error|timed? ?out/i
const BALANCE = /insufficient[_ ]?(balance|quota|credit|funds)|exceeded your current quota|credit balance is too low|余额不足|欠费|账户已?欠|arrearage|out of credits|payment required|no resource package/i
const CONTEXT = /context[_ ](length|window)|maximum context|prompt is too long|too many (input )?tokens|exceeds? the (max|limit).*token|上下文.*(超|长)|input length/i
const REDACT = /\b(sk|key|tvly|xai|gsk|AIza)[-_A-Za-z0-9.]{12,}/g

/** Keys sometimes echo back in vendor errors; they must not reach logs or the screen. */
export const redact = (s: string): string => s.replace(REDACT, m => `${m.slice(0, 4)}…`)

function rootCode(e: unknown): string {
  let out = ''
  for (let x = e as { message?: string; code?: string; cause?: unknown } | undefined, i = 0; x && i < 5; x = x.cause as typeof x, i++) out += ` ${x.code ?? ''} ${x.message ?? ''}`
  return out
}

export function classifyStatus(status: number, body: string, retryAfterMs?: number): ProviderError {
  const msg = redact(body.slice(0, 600)) || `HTTP ${status}`
  const make = (k: ErrorKind) => new ProviderError(k, msg, status, retryAfterMs)
  if (status === 402 || BALANCE.test(body)) return make('balance')
  if (status === 401 || status === 403) return make('auth')
  if (status === 413 || (status >= 400 && status < 500 && CONTEXT.test(body))) return make('context')
  if (status === 404 || status === 405) return make('not_found')
  if (status === 429) return make('rate_limit')
  if (status >= 500 || status === 408 || status === 409) return make('server')
  return make('bad_request')
}

/** Maps SDK, fetch and stream failures onto one set of kinds. */
export function classifyError(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e
  const x = e as { name?: string; status?: number; message?: string; error?: unknown; headers?: { get?(n: string): string | null } }
  if (x?.name === 'AbortError' || x?.name === 'APIUserAbortError') return new ProviderError('aborted', 'aborted')
  if (typeof x?.status === 'number') {
    const ra = x.headers?.get?.('retry-after')
    const ms = ra ? (Number.isFinite(+ra) ? +ra * 1000 : Math.max(0, Date.parse(ra) - Date.now())) : undefined
    const body = typeof x.error === 'object' && x.error ? messageOf(x.error) : ''
    return classifyStatus(x.status, body || x.message || '', ms)
  }
  const chain = rootCode(e)
  if (/Invalid URL|ERR_INVALID_URL/i.test(chain)) return new ProviderError('address', redact(chain.trim()))
  if (NET.test(chain)) return new ProviderError('network', redact(chain.trim()))
  const body = x?.error ? messageOf(x.error) : ''
  if (/overloaded|server_error|internal/i.test(`${chain} ${body}`)) return new ProviderError('server', redact(body || chain.trim()))
  if (/rate.?limit/i.test(`${chain} ${body}`)) return new ProviderError('rate_limit', redact(body || chain.trim()))
  return new ProviderError('bad_request', redact(body || x?.message || String(e)))
}

function messageOf(o: unknown): string {
  if (typeof o === 'string') return o
  if (!o || typeof o !== 'object') return ''
  const r = o as Record<string, unknown>
  const inner = r.error && typeof r.error === 'object' ? (r.error as Record<string, unknown>) : r
  return [inner.type, inner.code, inner.message].filter(v => typeof v === 'string' && v).join(': ') || JSON.stringify(o)
}

export function retryTitle(e: ProviderError): string {
  const title = errorAdvice(e).title
  return e.status ? title + ' · HTTP ' + e.status : title
}

export function errorAdvice(e: ProviderError, keyUrl?: string): { title: string; hint: string } {
  if (e.kind === 'auth' && /ChatGPT/.test(e.message))
    return { title: L('ChatGPT 授权失败', 'ChatGPT authorization failed'), hint: L('请在 /provider 里重新登录 ChatGPT', 'Sign in to ChatGPT again in /provider') }
  if (/Claude Agent|Claude CLI|claude-agent-sdk/.test(e.message) && (e.kind === 'auth' || e.kind === 'address'))
    return { title: L('Claude Agent 不可用', 'Claude Agent unavailable'), hint: L('检查本机 Claude CLI 安装并运行 claude auth login', 'Check the local Claude CLI installation and run claude auth login') }
  const at = keyUrl ? ` ${keyUrl}` : ''
  switch (e.kind) {
    case 'auth':
      return { title: L('key 无效', 'Invalid key'), hint: L(`确认 key 复制完整，并且来自所选的站点/套餐。重新获取：${at}`, `Check that the whole key was copied and that it belongs to the selected site or plan. Get one at:${at}`) }
    case 'balance':
      return { title: L('余额不足', 'Out of credit'), hint: L('key 有效，但账户没有可用额度。请到厂商控制台充值或领取额度。', 'The key works but the account has no credit left. Top up in the vendor console.') }
    case 'network':
      return { title: L('网络不通', 'Cannot connect'), hint: L('检查网络、代理（HTTPS_PROXY）或防火墙；本地服务请确认已启动。', 'Check your network, proxy (HTTPS_PROXY) or firewall. For a local server, make sure it is running.') }
    case 'address':
    case 'not_found':
      return { title: L('地址不对', 'Wrong address'), hint: L('服务器可以访问，但这个地址没有对应接口。检查 baseURL 和协议类型。', 'The server answered but has no such endpoint. Check the base URL and protocol.') }
    case 'rate_limit':
      return { title: L('被限流', 'Rate limited'), hint: L('稍等片刻再试。', 'Wait a moment and try again.') }
    case 'context':
      return { title: L('超出上下文长度', 'Context is full'), hint: L('用 /compact 压缩，或 /clear 开始新对话。', 'Use /compact to summarise or /clear to start over.') }
    case 'server':
      return { title: L('厂商服务出错', 'Vendor error'), hint: L('通常是临时问题，稍后重试。', 'Usually temporary; try again later.') }
    case 'interrupted':
      return { title: L('连接中断', 'Connection dropped'), hint: L('回复传到一半断开了。', 'The reply was cut off midway.') }
    case 'aborted':
      return { title: L('已中断', 'Interrupted'), hint: '' }
    default:
      return { title: L('请求被拒绝', 'Request rejected'), hint: '' }
  }
}
