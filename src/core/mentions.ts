import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { expandPath } from '../permission/paths.ts'
import { readText } from '../tools/files.ts'
import type { Block, UserMessage } from './types.ts'

const TOKEN = /(^|\s)@(?:"([^"]+)"|([^\s"]+))/g
const IMAGE: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }

export const mentionsOf = (text: string): string[] => [...new Set([...text.matchAll(TOKEN)].map(m => m[2] ?? m[3]!.replace(/[,.;:!?，。；：！？）)]+$/, '')))]

/** Attaches files named with @path to a message, so the model need not read them first. */
export function withMentions(text: string, cwd: string, allowed: (file: string) => boolean = () => true): UserMessage {
  const blocks: Block[] = [{ type: 'text', text }]
  for (const m of mentionsOf(text)) {
    const file = expandPath(m, cwd)
    const st = statSync(file, { throwIfNoEntry: false })
    if (!st?.isFile() || !allowed(file)) continue
    const mt = IMAGE[path.extname(file).toLowerCase()]
    if (mt) {
      if (st.size <= 5 * 1024 * 1024) blocks.push({ type: 'image', mediaType: mt, data: readFileSync(file).toString('base64') })
      continue
    }
    try {
      const lines = readText(file).text.split('\n')
      const part = lines.slice(0, 1500).join('\n').slice(0, 80_000)
      blocks.push({ type: 'text', hidden: true, text: `<file path=${JSON.stringify(m)}>\n${part}\n</file>${lines.length > 1500 || part.length >= 80_000 ? '\n(The file is longer; read the rest with the read tool.)' : ''}` })
    } catch {
      // Binary or unreadable: the model can still try with its tools.
    }
  }
  return { role: 'user', blocks }
}
