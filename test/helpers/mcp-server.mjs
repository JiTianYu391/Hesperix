// A small MCP server for tests. Usage: node mcp-server.mjs modern|legacy|crash|hang [marker-file]
import { appendFileSync } from 'node:fs'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'

export function build(name = 'demo') {
  const s = new McpServer({ name, version: '1.2.3' }, { instructions: `Instructions of ${name}.` })
  s.registerTool('add', { description: 'Adds two numbers', inputSchema: z.object({ a: z.number(), b: z.number() }) }, async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }))
  s.registerTool('env', { description: 'Shows one environment variable', inputSchema: z.object({ name: z.string() }) }, async ({ name: n }) => ({ content: [{ type: 'text', text: process.env[n] ?? 'unset' }] }))
  s.registerTool('fail', { description: 'Always fails', inputSchema: z.object({}) }, async () => ({ content: [{ type: 'text', text: 'it broke' }], isError: true }))
  s.registerTool('picture', { description: 'Returns an image', inputSchema: z.object({}) }, async () => ({ content: [{ type: 'image', data: 'aGk=', mimeType: 'image/png' }] }))
  s.registerTool('die', { description: 'Ends the server', inputSchema: z.object({}) }, async () => process.exit(3))
  s.registerPrompt('review', { description: 'Reviews a file', argsSchema: z.object({ file: z.string() }) }, ({ file }) => ({ messages: [{ role: 'user', content: { type: 'text', text: `Please review ${file}` } }] }))
  s.registerResource('notes', 'demo://notes', { description: 'Notes' }, async uri => ({ contents: [{ uri: uri.href, text: 'remember the milk' }] }))
  return s
}

if (process.argv[1]?.endsWith('mcp-server.mjs')) {
  const [mode, marker] = process.argv.slice(2)
  if (marker) appendFileSync(marker, `${process.pid}\n`)
  if (mode === 'crash') {
    process.stderr.write('cannot find the database\n')
    process.exit(1)
  } else if (mode === 'hang') setInterval(() => {}, 1000)
  else if (mode === 'legacy') await build('old').connect(new StdioServerTransport())
  else serveStdio(() => build('new'))
}
