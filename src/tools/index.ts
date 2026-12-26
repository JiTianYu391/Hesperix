import { bashTool } from './bash.ts'
import { fileTools } from './files.ts'
import { gitTool } from './git.ts'
import { globTool, grepTool } from './search.ts'
import { todoTool } from './todo.ts'
import type { Tool } from './tool.ts'
import { webFetchTool } from './web-fetch.ts'

/** Tools that need nothing but a workspace. */
export const coreTools: Tool[] = [...fileTools, globTool, grepTool, bashTool, gitTool, todoTool, webFetchTool]
/** What a read-only agent may use; its shell and git are limited by plan mode as well. */
export const READ_ONLY_TOOLS = new Set(['read', 'glob', 'grep', 'bash', 'git', 'web_fetch', 'web_search', 'skill'])
