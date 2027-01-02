import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { fileDiff } from '../core/diff.ts'
import { L } from '../core/i18n.ts'
import type { FileDiff } from '../core/types.ts'
import { displayPath, expandPath, resolveReal } from '../permission/paths.ts'
import { defineTool, type Tool, type ToolContext, ToolError } from './tool.ts'

type Where = Pick<ToolContext, 'cwd' | 'root'>
const MAX_FILE = 20 * 1024 * 1024
/** Lines and characters a read without a limit returns. */
const PAGE_LINES = 1000
const PAGE_CHARS = 40_000
const MAX_LINES = 2000
const MAX_LINE = 2000
const MAX_CHARS = 120_000

interface TextFile {
  /** Content with \n line ends and without a byte order mark. */
  text: string
  bom: boolean
  crlf: boolean
}

/** Reads text without ever damaging a file that is not UTF-8. */
export function readText(file: string): TextFile {
  let st
  try {
    st = statSync(file)
  } catch (e) {
    throw new ToolError((e as NodeJS.ErrnoException).code === 'ENOENT' ? `File not found: ${file}${similar(file)}` : `Cannot open ${file}: ${(e as Error).message}`)
  }
  if (st.isDirectory()) throw new ToolError(`${file} is a directory`)
  if (!st.isFile()) throw new ToolError(`${file} is not a regular file`)
  if (st.size > MAX_FILE) throw new ToolError(`${file} is ${Math.round(st.size / 1048576)} MB, which is too large. Use grep, or bash with head/tail/sed.`)
  const buf = readFileSync(file)
  if (buf.subarray(0, 8192).includes(0)) throw new ToolError(`${file} is a binary file`)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf)
  } catch {
    throw new ToolError(`${file} is not UTF-8 text. Convert it with a command such as iconv, or edit it through bash.`)
  }
  const bom = text.startsWith('\uFEFF')
  if (bom) text = text.slice(1)
  const crlf = (text.match(/\r\n/g)?.length ?? 0) * 2 > (text.match(/\n/g)?.length ?? 0)
  return { text: text.replace(/\r\n/g, '\n'), bom, crlf }
}

const encode = (f: TextFile): string => `${f.bom ? '\uFEFF' : ''}${f.crlf ? f.text.replace(/\n/g, '\r\n') : f.text}`

function similar(file: string): string {
  try {
    const base = path.basename(file).toLowerCase()
    const stem = path.parse(base).name
    const near = readdirSync(path.dirname(file)).filter(f => f.toLowerCase() === base || path.parse(f.toLowerCase()).name === stem).slice(0, 3)
    return near.length ? `. Did you mean ${near.map(f => path.join(path.dirname(file), f)).join(' or ')}?` : ''
  } catch {
    return ''
  }
}

const exists = (p: string): boolean => {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

export interface Change {
  /** Absolute path as given. */
  file: string
  before: string | null
  /** null deletes the file. */
  after: string | null
  data?: string
}

/** Applies all changes or none: everything is written next to its target first, then moved into place. */
export function applyChanges(changes: Change[]): void {
  const staged: { tmp: string; target: string }[] = []
  const undo: (() => void)[] = []
  try {
    for (const c of changes) {
      if (c.after === null) continue
      const target = resolveReal(c.file)
      mkdirSync(path.dirname(target), { recursive: true })
      const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${staged.length}.tmp`)
      writeFileSync(tmp, c.data ?? c.after)
      staged.push({ tmp, target })
      if (c.before !== null) chmodSync(tmp, statSync(target).mode)
    }
    for (const { tmp, target } of staged) {
      const old = exists(target) ? readFileSync(target) : null
      renameSync(tmp, target)
      undo.push(() => (old === null ? unlinkSync(target) : writeFileSync(target, old)))
    }
    for (const c of changes) {
      if (c.after !== null) continue
      const link = lstatSync(c.file).isSymbolicLink()
      const old = link ? null : readFileSync(c.file)
      const mode = lstatSync(c.file).mode
      unlinkSync(c.file)
      if (old) undo.push(() => writeFileSync(c.file, old, { mode }))
    }
  } catch (e) {
    for (const u of undo.reverse()) {
      try {
        u()
      } catch {
        // Keep restoring the others; the original error is what gets reported.
      }
    }
    for (const { tmp } of staged) rmSync(tmp, { force: true })
    throw new ToolError(`Nothing was changed. Writing failed: ${(e as Error).message}`)
  }
}

const markSeen = (ctx: Pick<ToolContext, 'seen'>, file: string): void => {
  try {
    ctx.seen.set(resolveReal(file), statSync(file).mtimeMs)
  } catch {
    // Deleted meanwhile.
  }
}

const IMAGE: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }

export const readTool = defineTool({
  name: 'read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  label: 'Read',
  description: `Read a file, or list a directory.

- Text comes back with line numbers in the form "<number>\\t<line>". The number and the tab are not part of the file; never include them in an edit.
- Returns the first ${PAGE_LINES} lines (at most ${PAGE_CHARS} characters). For longer files pass offset (first line, starting at 1) and limit (at most ${MAX_LINES}). If you know which part you need, read only that part.
- Lines you have already read stay in the conversation: as long as the file has not changed, reading them again only returns a note.
- Images (png, jpg, gif, webp) are shown to you if the model accepts images.
- Read several files at once by making several calls in the same reply.
- Read a file before you change it. To find something in a large codebase, use grep or glob first.`,
  input: z.object({
    path: z.string().min(1).describe('File or directory; relative paths start at the working directory'),
    offset: z.number().int().min(1).optional().describe('First line to read (1 = first line)'),
    limit: z.number().int().min(1).optional().describe('Number of lines to read'),
  }),
  parallel: true,
  title: i => i.path + (i.offset ? `:${i.offset}${i.limit ? `-${i.offset + i.limit - 1}` : ''}` : ''),
  access: (i, c) => ({ kind: 'read', paths: [expandPath(i.path, c.cwd)] }),
  async run(i, ctx) {
    const file = expandPath(i.path, ctx.cwd)
    if (exists(file) && statSync(file, { throwIfNoEntry: false })?.isDirectory()) {
      const items = readdirSync(file, { withFileTypes: true }).map(d => d.name + (d.isDirectory() ? '/' : d.isSymbolicLink() ? '@' : '')).sort()
      return { text: items.slice(0, 1000).join('\n') + (items.length > 1000 ? `\n[… ${items.length - 1000} more]` : '') || '(empty directory)', display: { kind: 'summary', text: L(`${items.length} 项`, `${items.length} entries`) } }
    }
    const mt = IMAGE[path.extname(file).toLowerCase()]
    if (mt) {
      const st = statSync(file, { throwIfNoEntry: false })
      if (!st) throw new ToolError(`File not found: ${file}${similar(file)}`)
      if (st.size > 5 * 1024 * 1024) throw new ToolError('The image is larger than 5 MB')
      return { text: `Image ${i.path} (${st.size} bytes) follows.`, images: [{ type: 'image', mediaType: mt, data: readFileSync(file).toString('base64') }], display: { kind: 'summary', text: L('图片', 'image') } }
    }
    const { text } = readText(file)
    markSeen(ctx, file)
    if (!text) return { text: '(the file is empty)', display: { kind: 'summary', text: L('空文件', 'empty file') } }
    const lines = text.split('\n')
    if (lines.at(-1) === '') lines.pop()
    const start = (i.offset ?? 1) - 1
    if (start >= lines.length) throw new ToolError(`The file has only ${lines.length} lines`)
    const real = resolveReal(file)
    const st = statSync(file)
    const last = Math.min(lines.length, start + Math.min(i.limit ?? PAGE_LINES, MAX_LINES))
    const marks = ctx.reads.get(real) ?? []
    const have = marks.find(r => r.mtimeMs === st.mtimeMs && r.size === st.size && (r.from <= start && r.to >= last || r.from === start && r.asked === last))
    if (have) {
      // Someone who asks once more gets the text: it may have been overlooked.
      ctx.reads.set(real, marks.filter(r => r !== have))
      return { text: `Unchanged: lines ${start + 1}-${Math.min(last, have.to)} of ${lines.length} are already in this conversation, from your earlier read of lines ${have.from + 1}-${have.to}.`, display: { kind: 'summary', text: L('未改动，已在上下文里', 'unchanged, already in context') } }
    }
    const room = i.limit === undefined ? PAGE_CHARS : MAX_CHARS
    const part = lines.slice(start, last)
    let out = ''
    let n = 0
    for (const l of part) {
      const row = `${start + n + 1}\t${l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}… [line cut, ${l.length} characters]` : l}\n`
      if (out.length + row.length > room && n) break
      out += row
      n++
    }
    const end = start + n
    ctx.reads.set(real, [...marks.filter(r => r.mtimeMs === st.mtimeMs && r.size === st.size), { id: ctx.callId, mtimeMs: st.mtimeMs, size: st.size, from: start, to: end, asked: last }])
    if (end < lines.length) out += `\n[Lines ${start + 1}-${end} of ${lines.length}. Continue with offset ${end + 1}.]`
    return { text: out, display: { kind: 'summary', text: L(`读取 ${n} 行`, `Read ${n} lines`) } }
  },
})

function planWrite(i: { path: string; content: string }, ctx: Where & Pick<ToolContext, 'seen'>): Change {
  const file = expandPath(i.path, ctx.cwd)
  if (!exists(file)) return { file, before: null, after: i.content }
  if (statSync(file, { throwIfNoEntry: false })?.isDirectory()) throw new ToolError(`${i.path} is a directory`)
  const old = statSync(file, { throwIfNoEntry: false }) ? readText(file) : null
  if (!old) return { file, before: null, after: i.content }
  const seen = ctx.seen.get(resolveReal(file))
  if (seen === undefined) throw new ToolError(`${i.path} already exists and you have not read it. Read it first, then write, or use edit for a partial change.`)
  if (statSync(file).mtimeMs !== seen) throw new ToolError(`${i.path} changed on disk since you read it. Read it again before overwriting.`)
  const after = i.content.replace(/\r\n/g, '\n')
  return { file, before: old.text, after, data: encode({ ...old, text: after }) }
}

const diffsOf = (changes: Change[], cwd: string): FileDiff[] => changes.map(c => fileDiff(displayPath(c.file, cwd), c.before, c.after))
const count = (d: FileDiff[]): string => `+${d.reduce((n, f) => n + f.added, 0)} -${d.reduce((n, f) => n + f.removed, 0)}`

function commit(changes: Change[], ctx: ToolContext, text: string) {
  const files = diffsOf(changes, ctx.cwd)
  applyChanges(changes)
  for (const c of changes) if (c.after !== null) markSeen(ctx, c.file)
  return { text: `${text} (${count(files)} lines)`, display: { kind: 'diff' as const, files } }
}

export const writeTool = defineTool({
  name: 'write',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  label: 'Write',
  description: `Create a file, or replace the whole content of an existing one. Missing parent directories are created.

- To overwrite an existing file you must have read it in this conversation.
- For a change to part of a file use edit or multi_edit: they are cheaper and safer.
- Do not create documentation or summary files unless the user asked for them.`,
  input: z.object({ path: z.string().min(1).describe('File to write'), content: z.string().describe('The complete new content') }),
  title: i => i.path,
  access: (i, c) => ({ kind: 'write', paths: [expandPath(i.path, c.cwd)] }),
  preview: (i, c) => diffsOf([planWrite(i, c)], c.cwd),
  async run(i, ctx) {
    const c = planWrite(i, ctx)
    return commit([c], ctx, c.before === null ? `Created ${i.path}` : `Wrote ${i.path}`)
  },
})

interface Edit {
  path: string
  old: string
  new: string
  replace_all?: boolean | undefined
}

const lineAt = (s: string, i: number): number => s.slice(0, i).split('\n').length

function replaceIn(text: string, e: Edit, label: string): string {
  const old = e.old.replace(/\r\n/g, '\n')
  const next = e.new.replace(/\r\n/g, '\n')
  if (old === next) throw new ToolError(`${label}: old and new are identical`)
  const first = text.indexOf(old)
  if (first < 0) throw new ToolError(`${label}: the old text was not found.${nearMiss(text, old)}`)
  if (e.replace_all) return text.split(old).join(next)
  const second = text.indexOf(old, first + 1)
  if (second >= 0) {
    const at: number[] = []
    for (let i = first; i >= 0 && at.length < 6; i = text.indexOf(old, i + 1)) at.push(lineAt(text, i))
    throw new ToolError(`${label}: the old text occurs more than once (lines ${at.join(', ')}${at.length === 6 ? ', …' : ''}). Include more surrounding lines to make it unique, or set replace_all.`)
  }
  return text.slice(0, first) + next + text.slice(first + old.length)
}

/** Explains the usual reasons an exact match fails. */
function nearMiss(text: string, old: string): string {
  if (/^\s*\d+\t/m.test(old)) return ' It contains line numbers from the read tool; leave out the number and the tab.'
  const norm = (s: string) => s.split('\n').map(l => l.trim())
  const want = norm(old).filter((l, i, a) => l || (i > 0 && i < a.length - 1))
  const lines = norm(text)
  if (!want.length || !want[0]) return ' Read the file again and copy the text exactly.'
  for (let i = 0; i + want.length <= lines.length; i++)
    if (want.every((w, k) => lines[i + k] === w)) return ` Lines ${i + 1}-${i + want.length} differ only in whitespace; copy the indentation exactly:\n${text.split('\n').slice(i, i + want.length).join('\n')}`
  const line = lines.indexOf(want[0])
  return line >= 0 ? ` Line ${line + 1} matches the first line, but what follows is different. Read the file again.` : ' Read the file again and copy the text exactly.'
}

/** Applies edits in order, in memory. Edits to one file see the result of earlier ones. */
export function planEdits(edits: Edit[], cwd: string): Change[] {
  const files = new Map<string, { change: Change; src: TextFile; text: string }>()
  const problems: string[] = []
  edits.forEach((e, n) => {
    const file = expandPath(e.path, cwd)
    const label = edits.length > 1 ? `Edit ${n + 1} (${e.path})` : e.path
    try {
      const key = resolveReal(file)
      let f = files.get(key)
      if (!f) {
        if (!e.old && !exists(file)) {
          files.set(key, { change: { file, before: null, after: e.new }, src: { text: '', bom: false, crlf: false }, text: e.new })
          return
        }
        const src = readText(file)
        f = { change: { file, before: src.text, after: src.text }, src, text: src.text }
        files.set(key, f)
      }
      if (!e.old) {
        if (f.text) throw new ToolError(`${label}: old is empty, but the file already has content`)
        f.text = e.new
      } else f.text = replaceIn(f.text, e, label)
    } catch (err) {
      if (!(err instanceof ToolError)) throw err
      problems.push(err.message)
    }
  })
  if (problems.length) throw new ToolError(edits.length > 1 ? `No file was changed. ${problems.length} of ${edits.length} edits cannot be applied:\n${problems.map(p => `- ${p}`).join('\n')}` : problems[0]!)
  return [...files.values()].map(f => ({ ...f.change, after: f.text, ...(f.change.before === null ? {} : { data: encode({ ...f.src, text: f.text }) }) }))
}

const editShape = {
  old: z.string().describe('Exact text to replace, including indentation; must occur exactly once unless replace_all is set. Empty creates a new file.'),
  new: z.string().describe('Replacement text'),
  replace_all: z.boolean().optional().describe('Replace every occurrence, e.g. to rename a symbol'),
}
export const editTool = defineTool({
  name: 'edit',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  label: 'Edit',
  description: `Replace a piece of text in one file.

- old must match the file exactly, character for character, and be unique. Take it from a recent read and leave out the line numbers. Two or three lines of context are usually enough.
- For several changes, in one file or many, use multi_edit instead of repeated calls.`,
  input: z.object({ path: z.string().min(1).describe('File to change'), ...editShape }),
  title: i => i.path,
  access: (i, c) => ({ kind: 'write', paths: [expandPath(i.path, c.cwd)] }),
  preview: (i, c) => diffsOf(planEdits([i], c.cwd), c.cwd),
  run: async (i, ctx) => commit(planEdits([i], ctx.cwd), ctx, `Edited ${i.path}`),
})

export const multiEditTool = defineTool({
  name: 'multi_edit',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  label: 'MultiEdit',
  description: `Make many replacements in one or more files as a single step.

- All edits are checked before anything is written. If one cannot be applied, no file changes and you get the list of problems; fix those and send the whole batch again.
- Edits run in order. A later edit to the same file sees the result of the earlier ones.
- Each edit follows the rules of the edit tool: old is exact and unique, or replace_all is set. An empty old creates a new file.
- Prefer this over repeated edit calls: the user reviews one complete diff.`,
  input: z.object({ edits: z.array(z.object({ path: z.string().min(1).describe('File to change'), ...editShape })).min(1).max(200) }),
  title: i => {
    const p = [...new Set(i.edits.map(e => e.path))]
    return p.length === 1 ? `${p[0]} × ${i.edits.length}` : L(`${p.length} 个文件 · ${i.edits.length} 处`, `${p.length} files · ${i.edits.length} edits`)
  },
  access: (i, c) => ({ kind: 'write', paths: [...new Set(i.edits.map(e => expandPath(e.path, c.cwd)))] }),
  preview: (i, c) => diffsOf(planEdits(i.edits, c.cwd), c.cwd),
  run: async (i, ctx) => {
    const ch = planEdits(i.edits, ctx.cwd)
    return commit(ch, ctx, `Applied ${i.edits.length} edits to ${ch.length} files`)
  },
})

function planDelete(i: { paths: string[]; recursive?: boolean | undefined }, cwd: string): { changes: Change[]; dirs: string[] } {
  const changes: Change[] = []
  const dirs: string[] = []
  const seen = new Set<string>()
  const problems: string[] = []
  const add = (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    let before = ''
    if (!lstatSync(file).isSymbolicLink()) {
      try {
        before = readText(file).text
      } catch {
        before = '(binary)'
      }
    }
    changes.push({ file, before, after: null })
    if (changes.length > 2000) throw new ToolError('More than 2000 files; delete smaller directories separately')
  }
  const walk = (d: string) => {
    dirs.push(d)
    for (const e of readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : add(path.join(d, e.name))
  }
  for (const p of i.paths) {
    const file = expandPath(p, cwd)
    if (!exists(file)) problems.push(`${p}: not found`)
    else if (!lstatSync(file).isDirectory()) add(file)
    else if (i.recursive) walk(file)
    else problems.push(`${p}: is a directory; set recursive to delete it with everything inside`)
  }
  if (problems.length) throw new ToolError(`Nothing was deleted.\n${problems.map(p => `- ${p}`).join('\n')}`)
  return { changes, dirs }
}

export const deleteTool = defineTool({
  name: 'delete',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  label: 'Delete',
  description: `Delete files, or directories with recursive.

- Every path is checked first; if one does not exist, nothing is deleted.
- Deleted files cannot be recovered unless git tracks them. Delete only what the task requires.
- To move or rename a file use git (op "mv") or bash.`,
  input: z.object({
    paths: z.array(z.string().min(1)).min(1).max(500).describe('Files or directories to delete'),
    recursive: z.boolean().optional().describe('Allow deleting directories with all their content'),
  }),
  title: i => (i.paths.length === 1 ? i.paths[0]! : L(`${i.paths.length} 个路径`, `${i.paths.length} paths`)),
  access: (i, c) => ({ kind: 'write', paths: i.paths.map(p => expandPath(p, c.cwd)), ...(i.recursive ? { confirm: true } : {}) }),
  preview: (i, c) => diffsOf(planDelete(i, c.cwd).changes, c.cwd),
  async run(i, ctx) {
    const { changes, dirs } = planDelete(i, ctx.cwd)
    if (dirs.some(d => resolveReal(d) === resolveReal(ctx.root) || resolveReal(ctx.root).startsWith(resolveReal(d) + path.sep))) throw new ToolError('The workspace itself cannot be deleted')
    const out = commit(changes, ctx, `Deleted ${changes.length} files`)
    for (const d of dirs.reverse()) rmSync(d, { recursive: true, force: true })
    return out
  },
})

export const fileTools: Tool[] = [readTool, writeTool, editTool, multiEditTool, deleteTool]
