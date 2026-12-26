import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import lockfile from 'proper-lockfile'
import { z } from 'zod'
import { readJson, userDir, writeJson } from '../core/paths.ts'
import { listenForCallback, openBrowser } from '../mcp/oauth.ts'
import { classifyStatus, ProviderError } from './errors.ts'

const issuer = 'https://auth.openai.com'
export const resource = 'https://api.openai.com/v1'
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'))
const direct = 'chatgpt.tokens.use.direct'
const random = () => randomBytes(32).toString('base64url')
const file = (id: string) => userDir('chatgpt', createHash('sha256').update(id).digest('hex') + '.json')
interface Account {
  client: string
  sub: string
  session?: { access: string; refresh: string; expires: number; scope: string }
}
function hostId(): string {
  const path = userDir('chatgpt', 'host.json')
  const saved = readJson<string>(path)
  if (saved) return saved
  const id = 'urn:uuid:' + randomUUID()
  writeJson(path, id, true)
  return id
}
function invalid(reason: string): never {
  throw new ProviderError('auth', 'ChatGPT: ' + reason)
}
async function post(url: string, fields: Record<string, string>) {
  return fetch(url, { method: 'POST', body: new URLSearchParams(fields), redirect: 'error', signal: AbortSignal.timeout(15_000) })
}
async function exchange(client: string, fields: Record<string, string>, previous?: Account['session']) {
  const res = await post(issuer + '/api/accounts/oauth/token', { ...fields, client_id: client, resource })
  if (!res.ok) invalid('OAuth HTTP ' + res.status + '. Sign in again via /provider.')
  const t = z.object({
    access_token: z.string().min(1), refresh_token: z.string().min(1).optional(), expires_in: z.number().positive(),
    scope: z.string().optional(), id_token: z.string().optional(),
  }).parse(await res.json())
  const scope = t.scope ?? previous?.scope
  const refresh = t.refresh_token ?? previous?.refresh
  if (!scope || !scope.split(' ').includes(direct) || !refresh) invalid('ChatGPT plan access and offline access are required')
  return { identity: t.id_token, session: { access: t.access_token, refresh, expires: Date.now() + t.expires_in * 1000, scope } }
}

// A provider ID selects one registration. Never expose an ID token in a login URL.
export async function login(id: string, show: (url: string) => void, cancel?: AbortSignal) {
  const old = readJson<Account>(file(id))
  const state = random(), nonce = random(), verifier = random()
  const host = hostId()
  const callback = await listenForCallback(undefined, () => state, '/auth/callback')
  try {
    const redirect_uri = 'http://127.0.0.1:' + callback.port + '/auth/callback'
    const url = new URL(issuer + '/api/accounts/authorize')
    url.search = new URLSearchParams({
      ...(old ? { client_id: old.client } : { client_id: 'dynamic_agent_client', agent_name_hint: 'Hesperix' }),
      ext_agent_host_id: host, response_type: 'code', redirect_uri, resource, state, nonce,
      scope: 'openid profile email offline_access resource.invoke ' + direct,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString()
    const timeout = AbortSignal.timeout(180_000)
    const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout
    show(url.href)
    signal.throwIfAborted()
    openBrowser(url)
    const result = await Promise.race([callback.result, new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(new Error('ChatGPT login cancelled or timed out')), { once: true }))])
    const client = result.get('client_id') ?? old?.client
    const code = result.get('code')
    if (result.has('error') || !code || !client || client === 'dynamic_agent_client' || (old && old.client !== client)) invalid('Authorization failed')
    const { identity, session } = await exchange(client, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri })
    if (!identity) invalid('Missing ID token')
    const { payload } = await jwtVerify(identity, keys, { issuer, audience: client, requiredClaims: ['exp', 'sub'], algorithms: ['RS256'] })
    if (!payload.sub || payload.nonce !== nonce || (old && payload.sub !== old.sub)) invalid('Account mismatch')
    signal.throwIfAborted()
    await exclusive(id, async () => {
      signal.throwIfAborted()
      if (readJson<Account>(file(id))?.client !== old?.client) invalid('Registration changed')
      writeJson(file(id), { client, sub: payload.sub, session }, true)
    })
  } finally {
    callback.close()
  }
}

// A rotating grant must only be spent once, including across CLI processes.
async function exclusive<T>(id: string, run: () => Promise<T>): Promise<T> {
  const release = await lockfile.lock(file(id), { realpath: false, retries: { retries: 70, factor: 1.4, minTimeout: 30, maxTimeout: 500 } })
  try {
    return await run()
  } finally {
    await release()
  }
}

const pending = new Map<string, Promise<string>>()
export async function accessToken(id: string): Promise<string> {
  const a = readJson<Account>(file(id))
  if (!a?.session) invalid('Sign in via /provider')
  if (a.session.expires > Date.now() + 60_000) return a.session.access
  const running = pending.get(id)
  if (running) return running
  const refresh = exclusive(id, async () => {
    const latest = readJson<Account>(file(id))
    if (!latest?.session) invalid('Sign in via /provider')
    if (latest.session.expires > Date.now() + 60_000) return latest.session.access
    const { session } = await exchange(latest.client, { grant_type: 'refresh_token', refresh_token: latest.session.refresh }, latest.session)
    writeJson(file(id), { ...latest, session }, true)
    return session.access
  }).finally(() => pending.delete(id))
  pending.set(id, refresh)
  return refresh
}

export async function accountModels(id: string, signal?: AbortSignal) {
  const token = await accessToken(id)
  const timeout = AbortSignal.timeout(20_000)
  const res = await fetch(resource + '/models', { headers: { authorization: 'Bearer ' + token }, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  if (!res.ok) throw classifyStatus(res.status, 'ChatGPT model list')
  const { models } = z.object({ models: z.array(z.looseObject({ slug: z.string(), visibility: z.string() })) }).parse(await res.json())
  return models.filter(m => m.visibility === 'list').map(m => ({ ...m, id: m.slug }))
}

export async function logout(id: string) {
  if (!readJson<Account>(file(id))?.session) return
  return exclusive(id, () => revoke(id))
}

async function revoke(id: string) {
  const a = readJson<Account>(file(id))
  if (!a?.session) return
  const discovery = await fetch(issuer + '/.well-known/openid-configuration', { redirect: 'error', signal: AbortSignal.timeout(10_000) })
  const { revocation_endpoint } = z.object({ revocation_endpoint: z.string() }).parse(await discovery.json())
  if (new URL(revocation_endpoint).origin !== issuer) invalid('Invalid revocation endpoint')
  const res = await post(revocation_endpoint, { token: a.session.refresh, token_type_hint: 'refresh_token', client_id: a.client })
  if (!res.ok) invalid('Revocation failed. Retry removal.')
  writeJson(file(id), { client: a.client, sub: a.sub }, true)
}
