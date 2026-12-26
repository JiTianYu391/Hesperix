import { mkdtempSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair, SignJWT } from 'jose'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { userDir } from '../../src/core/paths.ts'
import { userText } from '../../src/core/types.ts'
import { type ChatRequest, clientFor, endpointKey, type StreamEvent } from '../../src/providers/client.ts'
import { resolveEndpoint } from '../../src/providers/registry.ts'
import { responsesBody } from '../../src/providers/responses.ts'
import { accessToken, accountModels, login, logout } from '../../src/providers/chatgpt.ts'

const keys = generateKeyPair('RS256')
vi.mock('jose', async original => ({
  ...await original<typeof import('jose')>(),
  createRemoteJWKSet: () => async () => (await keys).publicKey,
}))
vi.mock('../../src/mcp/oauth.ts', async original => ({
  ...await original<typeof import('../../src/mcp/oauth.ts')>(), openBrowser: vi.fn(),
}))
beforeEach(() => vi.stubEnv('HESPERIX_HOME', mkdtempSync(join(tmpdir(), 'hx-openai-'))))
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it('streams tool calls, counts cache hits and replays the exact Responses prefix only on the same API', async () => {
  const endpoint = resolveEndpoint('openai-responses', { preset: 'openai', variant: 'responses' }, 'k')
  const chat = resolveEndpoint('openai', { preset: 'openai' }, 'k')
  expect(endpointKey(chat)).not.toBe(endpointKey(endpoint))
  const req: ChatRequest = { endpoint, model: { id: 'model', label: 'Model', chat: true }, system: 'rules', messages: [userText('test')],
    cacheKey: 'hx-prefix', effort: 'high', tools: [{ name: 'read', description: 'read', schema: { type: 'object' } }] }
  const item = { type: 'function_call', name: 'read', arguments: '{ "path": "a" }', call_id: 'call1', id: 'fc_1' }
  const output = [{ type: 'reasoning', encrypted_content: 'opaque', summary: [] }, item]
  const events = [
    { type: 'response.output_item.added', output_index: 1, item },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: item.arguments },
    { type: 'response.completed', response: { output, usage: { input_tokens: 5000, output_tokens: 50, input_tokens_details: { cached_tokens: 4096 } } } },
  ]
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(String(url)).toBe('https://api.openai.com/v1/responses')
    expect(JSON.parse(String(init.body))).toMatchObject({ store: false, stream: true, prompt_cache_key: 'hx-prefix', reasoning: { effort: 'high' } })
    return new Response(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const client = await clientFor(endpoint)
  const got: StreamEvent[] = []
  for await (const event of client.stream(req)) got.push(event)
  expect(got.map(e => e.type)).toEqual(['tool_start', 'tool_input', 'usage', 'done'])
  const last = got.at(-1)!
  if (last.type !== 'done') throw Error('missing message')
  expect(last.message).toMatchObject({ stop: 'tool_use', usage: { cacheRead: 4096 }, blocks: [{ type: 'tool_call', id: 'call1', input: { path: 'a' } }] })
  req.messages.push(last.message, { role: 'user', blocks: [{ type: 'tool_result', id: 'call1', name: 'read', text: 'hello' }] })
  expect(responsesBody(req).input!.slice(1)).toEqual([...output, { type: 'function_call_output', call_id: 'call1', output: 'hello' }])
  expect(JSON.stringify(responsesBody({ ...req, model: { ...req.model, id: 'other' } }))).not.toContain('opaque')
})

it('checks loopback state, signed identity and scope, rotates once and revokes the latest grant', async () => {
  const local = fetch
  let nonce = '', rotations = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const form = init.body as URLSearchParams
    if (url.endsWith('/models')) {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer second')
      return Response.json({ models: [{ slug: 'model', visibility: 'list' }, { slug: 'other', visibility: 'hide' }] })
    }
    if (url.endsWith('/openid-configuration')) return Response.json({ revocation_endpoint: 'https://auth.openai.com/revoke' })
    if (url.endsWith('/revoke')) {
      expect(form.get('token')).toBe('rotated')
      return new Response()
    }
    expect(form.get('client_id')).toBe('issued')
    if (form.get('grant_type') === 'refresh_token') {
      rotations++
      return Response.json({ access_token: 'second', refresh_token: 'rotated', expires_in: 3600 })
    }
    const identity = await new SignJWT({ nonce }).setIssuer('https://auth.openai.com').setSubject('user').setAudience('issued')
      .setExpirationTime('5m').setProtectedHeader({ alg: 'RS256' }).sign((await keys).privateKey)
    return Response.json({ access_token: 'first', refresh_token: 'initial', scope: 'chatgpt.tokens.use.direct', expires_in: 1, id_token: identity })
  })
  const { promise, resolve } = Promise.withResolvers<string>()
  const attempt = login('account', resolve)
  const params = new URL(await promise).searchParams
  nonce = params.get('nonce')!
  expect(params.get('client_id')).toBe('dynamic_agent_client')
  const callback = params.get('redirect_uri')! + '?code=ok&client_id=issued&state='
  expect((await local(callback + 'wrong')).status).toBe(404)
  await local(callback + params.get('state'))
  await attempt
  if (process.platform !== 'win32') for (const name of readdirSync(userDir('chatgpt'))) expect(statSync(userDir('chatgpt', name)).mode & 0o077).toBe(0)
  expect(await Promise.all([accessToken('account'), accessToken('account')])).toEqual(['second', 'second'])
  expect(rotations).toBe(1)
  expect(await accountModels('account')).toMatchObject([{ id: 'model' }])
  await logout('account')
  await expect(accessToken('account')).rejects.toMatchObject({ kind: 'auth' })
  expect(() => resolveEndpoint('account', { preset: 'openai', variant: 'chatgpt', baseURL: 'https://example.org' })).toThrow()
})
