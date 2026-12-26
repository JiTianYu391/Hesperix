import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthClientProvider, OAuthDiscoveryState, StoredOAuthClientInformation, StoredOAuthTokens } from '@modelcontextprotocol/client'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { BRAND, env } from '../brand.ts'
import { L } from '../core/i18n.ts'
import { readJson, secureFile, userDir, writeJson } from '../core/paths.ts'

interface Saved {
  port?: number
  client?: StoredOAuthClientInformation
  tokens?: StoredOAuthTokens
  discovery?: OAuthDiscoveryState
}

const FILE = (): string => userDir('mcp-tokens.json')
type Entry = { getPassword(s?: AbortSignal): Promise<string | undefined | null>; setPassword(p: string, s?: AbortSignal): Promise<unknown>; deletePassword(s?: AbortSignal): Promise<unknown> }

/** The system keychain where there is one, otherwise a file only the user can read. */
export class TokenStore {
  private readonly id: string
  constructor(server: string, url: string) {
    this.id = `mcp:${server}:${createHash('sha256').update(url).digest('hex').slice(0, 12)}`
  }
  private async entry(): Promise<Entry | null> {
    if (env('NO_KEYRING')) return null
    try {
      const m = (await import('@napi-rs/keyring')) as unknown as { AsyncEntry: new (s: string, u: string) => Entry; default?: { AsyncEntry: new (s: string, u: string) => Entry } }
      return new (m.AsyncEntry ?? m.default!.AsyncEntry)(BRAND.name, this.id)
    } catch {
      return null
    }
  }
  async read(): Promise<Saved> {
    try {
      const v = await (await this.entry())?.getPassword(AbortSignal.timeout(5000))
      if (v) return JSON.parse(v) as Saved
    } catch {
      // No keychain service in this session.
    }
    secureFile(FILE())
    return readJson<Record<string, Saved>>(FILE())?.[this.id] ?? {}
  }
  async write(v: Saved | null): Promise<void> {
    let kept = false
    try {
      const e = await this.entry()
      if (e) {
        if (v) await e.setPassword(JSON.stringify(v), AbortSignal.timeout(5000))
        else await e.deletePassword(AbortSignal.timeout(5000)).catch(() => {})
        kept = true
      }
    } catch {
      // Falls through to the file.
    }
    const all = readJson<Record<string, Saved>>(FILE()) ?? {}
    if (v && !kept) all[this.id] = v
    else if (this.id in all) delete all[this.id]
    else return
    writeJson(FILE(), all, true)
  }
}

/** What the SDK asks for during OAuth. Without `open` it only refreshes; it never starts a login by itself. */
export class Provider implements OAuthClientProvider {
  private readonly store: TokenStore
  saved: Saved
  private verifier = ''
  readonly nonce = randomBytes(24).toString('base64url')
  private readonly open: ((url: URL) => void) | undefined
  private readonly o: { clientId?: string; scopes?: string }
  constructor(store: TokenStore, saved: Saved, o: { clientId?: string; scopes?: string }, open?: (url: URL) => void) {
    this.store = store
    this.saved = saved
    this.o = o
    this.open = open
  }
  private save(change: Partial<Saved>): Promise<void> {
    this.saved = { ...this.saved, ...change }
    return this.store.write(this.saved)
  }
  get redirectUrl(): string {
    return `http://127.0.0.1:${this.saved.port ?? 0}/callback`
  }
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: BRAND.name, redirect_uris: [this.redirectUrl], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...(this.o.scopes ? { scope: this.o.scopes } : {}) }
  }
  state(): string {
    return this.nonce
  }
  clientInformation(): StoredOAuthClientInformation | undefined {
    return this.o.clientId ? ({ client_id: this.o.clientId } as StoredOAuthClientInformation) : this.saved.client
  }
  saveClientInformation(client: OAuthClientInformationMixed): Promise<void> {
    return this.save({ client })
  }
  tokens(): StoredOAuthTokens | undefined {
    return this.saved.tokens
  }
  saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    return this.save({ tokens })
  }
  redirectToAuthorization(url: URL): void {
    this.open?.(url)
  }
  saveCodeVerifier(v: string): void {
    this.verifier = v
  }
  codeVerifier(): string {
    return this.verifier
  }
  discoveryState(): OAuthDiscoveryState | undefined {
    return this.saved.discovery
  }
  saveDiscoveryState(discovery: OAuthDiscoveryState): Promise<void> {
    return this.save({ discovery })
  }
  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    const { port, client, tokens, discovery } = this.saved
    const all = scope === 'all'
    const next: Saved = { ...(port ? { port } : {}), ...(client && !all && scope !== 'client' ? { client } : {}), ...(tokens && !all && scope !== 'tokens' ? { tokens } : {}), ...(discovery && !all && scope !== 'discovery' ? { discovery } : {}) }
    this.saved = next
    return this.store.write(next)
  }
}

/** Waits on a local port for the browser to come back from the login page. */
export async function listenForCallback(preferred: number | undefined, nonce: () => string, path = '/callback'): Promise<{ port: number; result: Promise<URLSearchParams>; close(): void }> {
  let done: (p: URLSearchParams) => void = () => {}
  const result = new Promise<URLSearchParams>(r => {
    done = r
  })
  const server = http.createServer((req, res) => {
    const u = URL.parse(req.url ?? '/', 'http://127.0.0.1')
    // Anything without the secret value of this login did not come from it.
    if (!u || u.pathname !== path || u.searchParams.get('state') !== nonce()) return void res.writeHead(404).end()
    const ok = u.searchParams.has('code')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer' })
    res.end(`<!doctype html><title>${BRAND.name}</title><body style="font:16px system-ui;margin:4em">${ok ? L('已收到授权，请回到终端查看登录结果。', 'Authorization received. Return to the terminal to check the result.') : L('登录没有完成，请回到终端查看。', 'The login did not complete. See the terminal.')}`)
    done(u.searchParams)
  })
  const listen = (port: number) =>
    new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
    })
  const port = await listen(preferred ?? 0).catch(() => listen(0))
  return { port, result, close() {
    server.close()
    server.closeIdleConnections()
  } }
}

/** Opens a page in the user's browser. Only web addresses, never through a shell. */
export function openBrowser(url: URL): void {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`Refusing to open ${url.protocol}`)
  const custom = env('BROWSER')
  const [cmd, args] = custom ? [custom, [url.href]] : process.platform === 'darwin' ? ['open', [url.href]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url.href]] : ['xdg-open', [url.href]]
  const p = spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true })
  p.on('error', () => {})
  p.unref()
}
