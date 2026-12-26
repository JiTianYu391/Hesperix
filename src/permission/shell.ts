/** A deliberately small shell reader: it only has to notice when a command is more than it seems. */
export interface ShellCommand {
  /** Simple commands, including those inside substitutions and subshells. */
  segments: string[]
  /** Uses substitution, redirection to a file, heredocs or anything this reader cannot follow. */
  opaque: boolean
}

/** What runs the commands. Without bash nothing counts as understood, so every command needs a question or a rule for all of them. */
export const dialect = { windows: process.platform === 'win32', posix: true }

export function splitShell(src: string): ShellCommand {
  const segments: string[] = []
  let opaque = !dialect.posix
  let cur = ''
  const flush = () => {
    const s = cur.trim()
    if (s) segments.push(s)
    cur = ''
  }
  const nested = (inner: string) => {
    opaque = true
    segments.push(...splitShell(inner).segments)
  }
  let i = 0
  while (i < src.length) {
    const c = src[i]!
    const rest = src.slice(i)
    if (c === '\\') {
      if (src[i + 1] === '\n') {
        i += 2
        continue
      }
      cur += src.slice(i, i + 2)
      i += 2
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1)
      if (end < 0) return { segments: [...segments, `${cur}${rest}`.trim()], opaque: true }
      cur += src.slice(i, end + 1)
      i = end + 1
    } else if (c === '"') {
      let j = i + 1
      while (j < src.length && src[j] !== '"') {
        if (src[j] === '\\') j += 2
        else if (src.startsWith('$(', j)) {
          const end = closing(src, j + 1)
          nested(src.slice(j + 2, end))
          j = end + 1
        } else if (src[j] === '`') {
          const end = src.indexOf('`', j + 1)
          if (end < 0) break
          nested(src.slice(j + 1, end))
          j = end + 1
        } else j++
      }
      if (j >= src.length) return { segments: [...segments, `${cur}${rest}`.trim()], opaque: true }
      cur += src.slice(i, j + 1)
      i = j + 1
    } else if (rest.startsWith('$(') || rest.startsWith('<(') || rest.startsWith('>(')) {
      const end = closing(src, i + 1)
      nested(src.slice(i + 2, end))
      cur += src.slice(i, end + 1)
      i = end + 1
    } else if (c === '`') {
      const end = src.indexOf('`', i + 1)
      if (end < 0) return { segments: [...segments, `${cur}${rest}`.trim()], opaque: true }
      nested(src.slice(i + 1, end))
      cur += src.slice(i, end + 1)
      i = end + 1
    } else if (c === '(' || c === ')' || ((c === '{' || c === '}') && /^[{}](\s|;|$)/.test(rest))) {
      opaque = true
      flush()
      i++
    } else if (c === '<' || c === '>' || /^\d?>&?/.test(rest) || rest.startsWith('&>')) {
      const m = /^(?:\d*>&\d|\d*&?>>?\s*\/dev\/null|<\s*\/dev\/null)(?=$|[\s;&|)])/.exec(rest)
      if (m) i += m[0].length
      else {
        opaque = true
        cur += c
        i++
      }
    } else if (rest.startsWith('&&') || rest.startsWith('||') || rest.startsWith('|&')) {
      flush()
      i += 2
    } else if (c === ';' || c === '|' || c === '&' || c === '\n') {
      flush()
      i++
    } else if (c === '#' && (i === 0 || /\s/.test(src[i - 1]!))) {
      const end = src.indexOf('\n', i)
      i = end < 0 ? src.length : end
    } else {
      cur += c
      i++
    }
  }
  flush()
  if (segments.some(s => /^(if|then|else|elif|fi|for|while|until|do|done|case|esac|function|select|\[\[|!)\b/.test(s))) opaque = true
  return { segments, opaque }
}

function closing(s: string, open: number): number {
  let depth = 0
  for (let i = open; i < s.length; i++) {
    if (s[i] === '\\') i++
    else if (s[i] === "'") {
      const e = s.indexOf("'", i + 1)
      if (e > 0) i = e
    } else if (s[i] === '(') depth++
    else if (s[i] === ')' && --depth === 0) return i
  }
  return s.length
}

/** Splits a simple command into words, removing quotes. */
export function words(cmd: string): string[] {
  const out: string[] = []
  let cur = ''
  let has = false
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!
    if (c === "'" || c === '"') {
      has = true
      for (i++; i < cmd.length && cmd[i] !== c; i++) cur += c === '"' && cmd[i] === '\\' && /["\\$`]/.test(cmd[i + 1] ?? '') ? cmd[++i] : cmd[i]
    } else if (c === '\\') {
      cur += cmd[++i] ?? ''
      has = true
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur)
      cur = ''
      has = false
    } else cur += c
  }
  if (has || cur) out.push(cur)
  return out
}

const WRAPPER = /^(?:timeout(?:\s+-\S+)*\s+\S+|time(?:\s+-p)?|nice(?:\s+-n\s*\S+|\s+-\d+)?|nohup|stdbuf(?:\s+-\S+)+|command|builtin|noglob|exec)\s+/
const ASSIGN = /^[A-Za-z_]\w*=(?:'[^']*'|"[^"$`]*"|[^\s$`'"]*)\s+/
const SAFE_ASSIGN = /^(?:NODE_ENV|CI|LANG|LC_\w+|TERM|TZ|FORCE_COLOR|NO_COLOR|RUST_BACKTRACE|RUST_LOG|PYTHONUNBUFFERED|DEBUG)=/

/** Removes wrappers such as `timeout 10` and environment assignments in front of the real command. */
export function unwrap(cmd: string, strict: boolean): string {
  let s = cmd.trim()
  for (let i = 0; i < 10; i++) {
    const n = s.replace(WRAPPER, '')
    const m = ASSIGN.exec(n)
    const next = m && (!strict || SAFE_ASSIGN.test(n)) ? n.slice(m[0].length) : n
    if (next === s) return s
    s = next
  }
  return s
}

const READ_ONLY = new Set(['ls', 'pwd', 'wc', 'whoami', 'date', 'uname', 'which', 'true', 'cat', 'head', 'tail', 'file', 'stat', 'du', 'df', 'basename', 'dirname', 'realpath', 'echo', 'nl', 'cut', 'tr', 'cmp', 'diff', 'tree', 'id', 'hostname'])

/** Every word of a command that could name a file, including the value of `--opt=value` and `-f/path`. */
export function pathWords(src: string): string[] {
  if (!dialect.windows) return wordsIn(src)
  // An unquoted `C:\x` means one thing to bash and another to PowerShell, so both readings are judged.
  const both = src.includes('\\') ? [...wordsIn(src), ...wordsIn(src.replace(/\\(?=[^\s"'\\])/g, '/'))] : wordsIn(src)
  // Git Bash writes `/c/x` for `C:\x`.
  return [...new Set(both.map(p => p.replace(/^\/(?:cygdrive\/)?([A-Za-z])(\/|$)/, '$1:/')))]
}
function wordsIn(src: string): string[] {
  return splitShell(src).segments.flatMap(s =>
    words(unwrap(s, false)).slice(1).flatMap(w => {
      if (!w.startsWith('-')) return [w]
      const v = /^--?[\w-]+=(.+)$/.exec(w)?.[1] ?? /^-\w((?:\/|~|\.\.|[A-Za-z]:[\\/]).*)$/.exec(w)?.[1]
      return v ? [v] : []
    }),
  )
}

/**
 * Commands that cannot change anything, so they run without asking even in plan mode.
 * `readable` says whether a path may be read freely; anything else needs a question.
 */
export function isReadOnlyCommand(src: string, readable: (p: string) => boolean = () => true): boolean {
  const { segments, opaque } = splitShell(src)
  if (opaque || !segments.length) return false
  const ok = segments.every(s => {
    if (/\$/.test(s.replace(/'[^']*'/g, ''))) return false
    const w = words(unwrap(s, true))
    const name = w[0] ?? ''
    if (name === 'git') return isReadOnlyGit(w.slice(1))
    if (name === 'date' && w.some(a => /^(-s|--set)/.test(a))) return false
    if (name === 'hostname' && w.length > 1) return false
    if (name === 'tree' && w.some(a => /^-o/.test(a))) return false
    if (name === 'file' && w.some(a => /^(-C|--compile)/.test(a))) return false
    return READ_ONLY.has(name)
  })
  if (!ok) return false
  // A wildcard directory could lead through a symlink, so it is not judged here.
  return segments.every(s => /^(echo|git)$/.test(words(unwrap(s, true))[0] ?? '') || pathWords(s).every(p => !/[*?[{][^/]*\//.test(p) && readable(p)))
}

const GIT_READ: Record<string, (a: string[]) => boolean> = {
  status: () => true,
  log: () => true,
  show: () => true,
  diff: () => true,
  blame: () => true,
  'rev-parse': () => true,
  'ls-files': () => true,
  'ls-tree': () => true,
  shortlog: a => a.length > 0,
  describe: () => true,
  'merge-base': () => true,
  'cat-file': a => !a.some(x => /^--filters/.test(x)),
  branch: a => a.every(x => /^(-a|-r|-v|-vv|--all|--remotes|--list|-l|--show-current|--verbose|--merged|--no-merged|--sort=.*|--format=.*)$/.test(x)),
  tag: a => a.length === 0 || (/^(-l|--list)$/.test(a[0]!) && a.every(x => !/^-[dfam]/.test(x))),
  remote: a => a.length === 0 || a.every(x => /^(-v|--verbose)$/.test(x)) || (a[0] === 'get-url' && a.length === 2),
  stash: a => a[0] === 'list' || a[0] === 'show',
  worktree: a => a[0] === 'list',
}
/** git arguments that read only; options that write files, read outside the repository or start programs are excluded. */
export function isReadOnlyGit(args: string[]): boolean {
  const [op, ...rest] = args
  // git accepts any unambiguous abbreviation of a long option, hence the prefix tests.
  if (!op || rest.some(a => /^(--ou|--ext|--textc|--up|--exe|--open|--no-i|--conte|-O)/.test(a))) return false
  // `git diff <outside> <outside>` compares files that have nothing to do with the repository.
  if (rest.some(a => /^([/~]|[A-Za-z]:[\\/])|(^|[\\/])\.\.([\\/]|$)/.test(a))) return false
  return Object.hasOwn(GIT_READ, op) && GIT_READ[op]!(rest)
}
