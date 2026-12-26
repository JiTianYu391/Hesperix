import { createHash, randomUUID } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createMcpHandler, McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import { z } from 'zod'

/** An MCP server over HTTP. `legacy` speaks only the protocol with sessions; `auth` wants a login first. */
export async function startMcpHttp(o: { mode: 'modern' | 'legacy'; auth?: boolean }) {
  const build = () => {
    const s = new McpServer({ name: `http-${o.mode}`, version: '1.0.0' })
    s.registerTool('echo', { description: 'Echoes', inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({ content: [{ type: 'text', text: `echo ${text}` }] }))
    return s
  }
  const modern = createMcpHandler(build, { legacy: 'reject' })
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>()
  const legacy = async (req: Request): Promise<Response> => {
    const id = req.headers.get('mcp-session-id')
    let t = id ? sessions.get(id) : undefined
    if (!t) {
      t = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: sid => void sessions.set(sid, t!) })
      await build().connect(t)
    }
    return t.handleRequest(req)
  }
  const state = { requests: [] as { method: string; path: string; headers: http.IncomingHttpHeaders }[], tokens: new Set<string>(), registered: 0, refreshed: 0 }
  const codes = new Map<string, string>()
  let base = ''
  const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', ...headers } })
  const token = () => {
    const t = randomUUID()
    state.tokens.add(t)
    return json({ access_token: t, token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-1' })
  }
  const route = async (req: Request): Promise<Response> => {
    const u = new URL(req.url)
    if (u.pathname.startsWith('/.well-known/oauth-protected-resource')) return o.auth ? json({ resource: `${base}/mcp`, authorization_servers: [base] }) : json({}, 404)
    if (u.pathname.startsWith('/.well-known/')) return o.auth ? json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] }) : json({}, 404)
    if (u.pathname === '/register') {
      state.registered++
      return json({ ...((await req.json()) as object), client_id: 'client-1' }, 201)
    }
    if (u.pathname === '/authorize') {
      const code = randomUUID()
      codes.set(code, u.searchParams.get('code_challenge')!)
      const to = new URL(u.searchParams.get('redirect_uri')!)
      to.searchParams.set('code', code)
      to.searchParams.set('state', u.searchParams.get('state')!)
      return new Response(null, { status: 302, headers: { location: to.href } })
    }
    if (u.pathname === '/token') {
      const f = new URLSearchParams(await req.text())
      if (f.get('grant_type') === 'refresh_token') {
        state.refreshed++
        return token()
      }
      const want = codes.get(f.get('code') ?? '')
      return want && createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') === want ? token() : json({ error: 'invalid_grant' }, 400)
    }
    if (u.pathname !== '/mcp') return json({}, 404)
    if (o.auth && !state.tokens.has((req.headers.get('authorization') ?? '').replace('Bearer ', ''))) return json({ error: 'unauthorized' }, 401, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` })
    return o.mode === 'modern' ? modern.fetch(req) : legacy(req)
  }
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    state.requests.push({ method: req.method!, path: req.url!, headers: req.headers })
    const headers = new Headers(Object.entries(req.headers).flatMap(([k, v]) => (typeof v === 'string' ? [[k, v] as [string, string]] : [])))
    const r = await route(new Request(new URL(req.url!, base), { method: req.method!, headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) })).catch(e => json({ error: String(e) }, 500))
    res.writeHead(r.status, Object.fromEntries(r.headers))
    if (r.body) for await (const c of r.body) res.write(c)
    res.end()
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    url: `${base}/mcp`, state,
    close: () => {
      server.closeAllConnections()
      return new Promise<void>(r => server.close(() => r()))
    },
  }
}
