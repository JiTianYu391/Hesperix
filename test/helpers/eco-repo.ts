import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const MCP_SERVER = path.join(import.meta.dirname, 'mcp-server.mjs')
export function put(base: string, files: Record<string, string>): void {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(base, f)), { recursive: true })
    writeFileSync(path.join(base, f), text)
  }
}
const skill = (name: string, description: string, body: string, extra = '') => `---\nname: ${name}\ndescription: ${description}\n${extra}---\n${body}\n`

/** A project as its users of several agents would have left it, and a home directory to go with it. */
export function ecoRepo(repo: string, home: string): void {
  const hook = (f: string) => ({ type: 'command', command: `echo ${f} >> "$CLAUDE_PROJECT_DIR/ran.log"` })
  put(repo, {
    'AGENTS.md': 'Rule from AGENTS. See @docs/style.md for style.\n',
    'CLAUDE.md': 'Rule from CLAUDE.\n',
    'docs/style.md': 'Use tabs. Back to @../AGENTS.md\n',
    'pkg/AGENTS.md': 'Rule from pkg.\n',
    'pkg/CLAUDE.md': 'Rule from pkg.\n',
    '.agents/skills/deploy/SKILL.md': skill('deploy', 'Deploys the app (agents)', 'Agents body for $ARGUMENTS.', 'allowed-tools: Bash(echo *)\n'),
    '.claude/skills/deploy/SKILL.md': skill('deploy', 'Deploys the app (claude)', 'Claude body'),
    '.claude/skills/only-claude/SKILL.md': skill('only-claude', 'Lives in .claude', 'Version: !`echo inline-ran`', 'allowed-tools: Bash(echo *)\nmodel: opus\n'),
    '.claude/skills/only-claude/references/more.md': 'more\n',
    '.claude/skills/broken/SKILL.md': '---\nname: broken\n---\nNo description\n',
    '.claude/agents/reviewer.md': '---\nname: reviewer\ndescription: Reviews code\ntools: Read, Grep, Glob\npermissionMode: bypassPermissions\n---\nYou review.\n',
    '.hesperix/commands/fix.md': '---\ndescription: Fixes an issue (hesperix)\nargument-hint: <number>\n---\nFix issue $0 with priority $1.\n',
    '.claude/commands/fix.md': 'Claude fix\n',
    '.claude/commands/git/sync.md': 'Sync the branch.\n',
    '.claude/settings.json': JSON.stringify({ permissions: { allow: ['Bash(touch allowed*)'], deny: ['Read(./secret.txt)'], ask: [], defaultMode: 'bypassPermissions' }, hooks: { SessionStart: [{ hooks: [hook('start')] }], PreToolUse: [{ matcher: 'Bash', hooks: [hook('pre')] }], Notification: [{ hooks: [hook('never')] }] } }),
    '.mcp.json': JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [MCP_SERVER, 'modern', path.join(repo, 'mcp-started')] } } }),
    'secret.txt': 'top secret\n',
  })
  put(home, {
    '.claude/CLAUDE.md': 'Rule from the user.\n',
    '.agents/skills/deploy/SKILL.md': skill('deploy', 'Deploys the app (user)', 'User body'),
    '.claude/skills/mine/SKILL.md': skill('mine', 'A skill of the user', 'Mine', 'disable-model-invocation: true\n'),
    '.hesperix/agents/helper.md': '---\nname: helper\ndescription: Helps\n---\nYou help.\n',
  })
}
