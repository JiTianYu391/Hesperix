import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { PermissionEngine, suggestRule } from '../../src/permission/engine.ts'
import { insideWorkspace } from '../../src/permission/paths.ts'
import { dialect, isReadOnlyCommand, pathWords, splitShell, unwrap, words } from '../../src/permission/shell.ts'

let root: string
let outside: string
beforeAll(() => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'hx-perm-')))
  process.env.HESPERIX_HOME = path.join(base, 'home')
  root = path.join(base, 'repo')
  outside = path.join(base, 'outside')
  for (const d of [path.join(root, 'src'), path.join(root, '.git'), outside]) mkdirSync(d, { recursive: true })
  writeFileSync(path.join(root, 'src/a.ts'), '')
  writeFileSync(path.join(root, '.env'), 'X=1')
  writeFileSync(path.join(outside, 'secret'), '')
  symlinkSync(outside, path.join(root, 'link'))
  symlinkSync(path.join(outside, 'not-yet'), path.join(root, 'dangling'))
})
const engine = (rules: { allow?: string[]; ask?: string[]; deny?: string[] } = {}, mode: 'plan' | 'default' | 'accept-edits' | 'bypass' = 'default') => {
  const e = new PermissionEngine({ root, cwd: root, mode })
  e.addRules(rules, 'test', root)
  return e
}
const cmd = (command: string) => ({ kind: 'command', command }) as const
const write = (...p: string[]) => ({ kind: 'write', paths: p.map(x => path.resolve(root, x)) }) as const
const read = (...p: string[]) => ({ kind: 'read', paths: p.map(x => path.resolve(root, x)) }) as const

describe('shell reader', () => {
  it('finds every command in a compound line', () => {
    expect(splitShell('a && b || c; d | e & f').segments).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
    expect(splitShell('echo "a && b; $(rm -rf x)"')).toEqual({ segments: ['rm -rf x', 'echo "a && b; $(rm -rf x)"'], opaque: true })
    expect(splitShell("echo 'a; b'")).toEqual({ segments: ["echo 'a; b'"], opaque: false })
    expect(splitShell('ls 2>&1 >/dev/null').opaque).toBe(false)
    expect(splitShell('ls > x').opaque).toBe(true)
    expect(splitShell('ls >/dev/nullx').opaque).toBe(true)
    expect(splitShell('cat <<EOF\nx\nEOF').opaque).toBe(true)
    expect(splitShell('if true; then rm x; fi').opaque).toBe(true)
  })
  it('sees through wrappers', () => {
    expect(unwrap('timeout 10 nice -n 5 npm test', true)).toBe('npm test')
    expect(unwrap('NODE_ENV=test npm test', true)).toBe('npm test')
    expect(unwrap('LD_PRELOAD=x npm test', true)).toBe('LD_PRELOAD=x npm test')
    expect(unwrap('LD_PRELOAD=x rm y', false)).toBe('rm y')
    expect(words(`git commit -m "a \\"b\\" c" 'd e'`)).toEqual(['git', 'commit', '-m', 'a "b" c', 'd e'])
  })
  it.each([
    ['git status', true], ['git diff HEAD~1 | head -5', true], ['ls -la && pwd', true], ['git log --oneline -5', true],
    ['git branch -D x', false], ['git diff --output=x', false], ['git diff --ext-diff', false], ['git diff --outp=x', false], ['git diff --no-index a b', false], ['git -c core.pager=x log', false],
    ['git stash', false], ['git diff /etc/passwd /dev/null', false], ['git diff ../x', false], ['git diff main..dev', true], ['git stash list', true], ['cat a > b', false], ['cat $(rm x)', false], ['cat $FILE', false], ['find . -delete', false], ['rm x', false], ['ls; rm x', false], ['ls\nrm x', false], ['echo `rm x`', false], ['tree -o x', false], ['', false],
  ])('read-only: %s → %s', (c, want) => expect(isReadOnlyCommand(c)).toBe(want))
})

describe('paths', () => {
  it('resolves symlinks before judging', () => {
    expect(insideWorkspace(root, path.join(root, 'src/new/deep.ts'))).toBe(true)
    expect(insideWorkspace(root, path.join(root, '../outside/x'))).toBe(false)
    expect(insideWorkspace(root, path.join(root, 'link/x'))).toBe(false)
    expect(insideWorkspace(root, path.join(root, 'dangling'))).toBe(false)
    expect(insideWorkspace(root, `${root}-sibling/x`)).toBe(false)
  })
})

describe('engine', () => {
  it('asks for writes and commands by default, never writes outside', () => {
    const e = engine({ allow: ['Edit', 'Bash'] })
    expect(engine().check(write('src/a.ts')).type).toBe('ask')
    expect(engine().check(cmd('npm test')).type).toBe('ask')
    expect(engine().check(cmd('git status')).type).toBe('allow')
    expect(e.check(write('src/a.ts')).type).toBe('allow')
    expect(e.check(write('link/x')).type).toBe('deny')
    expect(e.check(write('../x')).type).toBe('deny')
    expect(e.check(write('dangling')).type).toBe('deny')
  })
  it('reads the workspace freely and asks elsewhere, also through the shell', () => {
    const e = engine()
    expect(e.check(read('src/a.ts')).type).toBe('allow')
    expect(e.check(read('link/secret')).type).toBe('ask')
    expect(e.check(cmd('cat src/a.ts')).type).toBe('allow')
    expect(e.check(cmd(`cat ${outside}/secret`)).type).toBe('ask')
    expect(e.check(cmd(`cat "${outside}/secret"`)).type).toBe('ask')
    expect(e.check(cmd('cat link/secret')).type).toBe('ask')
    expect(e.check(cmd('cat */secret')).type).toBe('ask')
    expect(e.check(cmd('cat ~/.ssh/id_rsa')).type).toBe('ask')
    expect(e.check(cmd('wc --files0-from=/etc/passwd')).type).toBe('ask')
  })
  it('reads Windows paths the way each shell would', () => {
    const was = { ...dialect }
    try {
      dialect.windows = true
      expect(pathWords('cat /c/Users/x "C:\\a b\\y"')).toEqual(expect.arrayContaining(['c:/Users/x', 'C:/a b/y']))
      expect(pathWords('cat C:\\Users\\x src\\a.ts')).toEqual(expect.arrayContaining(['C:/Users/x', 'src/a.ts']))
      // `\` does not escape a quote in PowerShell, so nothing is taken for harmless there.
      dialect.posix = false
      expect(isReadOnlyCommand('ls')).toBe(false)
      expect(engine({ allow: ['Bash(echo *)'] }).check(cmd('echo hi')).type).toBe('ask')
      expect(engine({ allow: ['Bash'] }).check(cmd('echo hi')).type).toBe('allow')
    } finally {
      Object.assign(dialect, was)
    }
  })
  it('a rule for a directory outside holds when the way there is a link', () => {
    const real = path.join(outside, 'real')
    mkdirSync(real, { recursive: true })
    writeFileSync(path.join(real, 'f'), '')
    symlinkSync(real, path.join(outside, 'alias'))
    symlinkSync(root, path.join(real, 'away'))
    const at = path.join(outside, 'alias').split(path.sep).join('/').replace(/^\/?/, '/')
    const e = new PermissionEngine({ root: path.join(root, 'src'), cwd: path.join(root, 'src') })
    e.addRules({ allow: [`Read(/${at})`] }, 'test', root)
    const t = (p: string) => e.check({ kind: 'read', paths: [path.join(outside, p)] }).type
    expect([t('alias/f'), t('real/f'), t('secret'), t('alias/away/x')]).toEqual(['allow', 'allow', 'ask', 'ask'])
  })
  it('never lets anyone read the key file', () => {
    const e = engine({ allow: ['Read', 'Bash'] })
    expect(e.check(read('../home/.hesperix/credentials.json')).type).toBe('deny')
    expect(e.check(cmd('cat ~/.hesperix/credentials.json')).type).toBe('deny')
  })
  it('plan mode only reads, whatever the rules say', () => {
    const e = engine({ allow: ['Edit', 'Bash'] }, 'plan')
    expect(e.check(write('src/a.ts')).type).toBe('deny')
    expect(e.check(cmd('npm test')).type).toBe('deny')
    expect(e.check(cmd('git log')).type).toBe('allow')
    expect(engine({}, 'accept-edits').check(write('src/a.ts'), { mode: 'plan' }).type).toBe('deny')
  })
  it('accept-edits still asks for commands and for files that run later', () => {
    const e = engine({ allow: ['Edit'] }, 'accept-edits')
    expect(e.check(write('src/a.ts')).type).toBe('allow')
    expect(e.check(cmd('npm test')).type).toBe('ask')
    for (const p of ['.git/hooks/pre-commit', '.hesperix/config.json', '.mcp.json', '.claude/settings.json', '.vscode/tasks.json']) expect(e.check(write(p)).type).toBe('ask')
    expect(e.check({ ...write('src'), confirm: true }).type).toBe('ask')
  })
  it('deny beats ask beats allow', () => {
    const e = engine({ allow: ['Bash(git *)', 'Edit(src/**)'], ask: ['Bash(git commit *)'], deny: ['Bash(git push:*)', 'Edit(src/a.ts)'] }, 'accept-edits')
    expect(e.check(cmd('git add .')).type).toBe('allow')
    expect(e.check(cmd('git commit -m x')).type).toBe('ask')
    expect(e.check(cmd('git push')).type).toBe('deny')
    expect(e.check(cmd('git add . && git push origin main')).type).toBe('deny')
    expect(e.check(cmd('echo $(git push)')).type).toBe('deny')
    expect(e.check(cmd('FOO=1 git push')).type).toBe('deny')
    expect(e.check(write('src/a.ts')).type).toBe('deny')
    expect(e.check(write('src/b.ts')).type).toBe('allow')
  })
  it('every part of a compound command must be allowed', () => {
    const e = engine({ allow: ['Bash(npm test *)', 'Bash(git add *)'] })
    expect(e.check(cmd('npm test')).type).toBe('allow')
    expect(e.check(cmd('npm test && git add .')).type).toBe('allow')
    expect(e.check(cmd('npm test && rm -rf /')).type).toBe('ask')
    expect(e.check(cmd('npm testx')).type).toBe('ask')
    expect(e.check(cmd('npm test > out')).type).toBe('ask')
  })
  it('file rules cover the shell and other tools', () => {
    const e = engine({ deny: ['Read(.env)'], allow: ['Bash'] })
    expect(e.check(read('.env')).type).toBe('deny')
    expect(e.check(write('.env')).type).toBe('deny')
    expect(e.check(cmd('cat .env')).type).toBe('deny')
    expect(e.check(cmd('cat src/a.ts')).type).toBe('allow')
  })
  it('reports rules it cannot map and stays strict', () => {
    const e = engine({ allow: ['Telepathy', 'mcp__s__t(x:1)', 'Bash(ls *)'], deny: ['mcp__s__t(x:1)', '((('] })
    expect(e.ignored.length).toBe(3)
    expect(e.check({ kind: 'tool', name: 'mcp__s__t' }).type).toBe('deny')
    expect(engine({ allow: ['mcp__s'] }).check({ kind: 'tool', name: 'mcp__s__t' }).type).toBe('allow')
    expect(engine({ allow: ['mcp__s'] }).check({ kind: 'tool', name: 'mcp__sx__t' }).type).toBe('ask')
    expect(engine({ allow: ['mcp__*'] }).check({ kind: 'tool', name: 'mcp__s__t' }).type).toBe('ask')
  })
  it('matches web domains exactly', () => {
    const e = engine({ allow: ['WebFetch(domain:example.com)'], deny: ['WebFetch(domain:*.bad.com)'] })
    const f = (url: string) => e.check({ kind: 'fetch', url }).type
    expect(f('https://example.com/x')).toBe('allow')
    expect(f('https://example.com.evil.net/')).toBe('ask')
    expect(f('https://a.bad.com/')).toBe('deny')
  })
  it('remembers per project, outside the repository', () => {
    engine().remember('Bash(make lint)')
    expect(engine().check(cmd('make lint')).type).toBe('allow')
    expect(new PermissionEngine({ root: outside, cwd: outside }).check(cmd('make lint')).type).toBe('ask')
  })
  it('suggests narrow rules', () => {
    const s = (c: string) => suggestRule(cmd(c))?.rule
    expect(s('npm run test -- --x')).toBe('Bash(npm run test *)')
    expect(s('cargo build --release')).toBe('Bash(cargo build *)')
    expect(s('rm -rf build')).toBe('Bash(rm -rf build)')
    expect(s('python x.py')).toBe('Bash(python x.py)')
    expect(s('git push origin main')).toBeUndefined()
    expect(s('a && b')).toBeUndefined()
    const r = suggestRule(read('../outside'))!
    expect(engine({ allow: [r.rule] }).check(read('../outside/secret')).type).toBe('allow')
  })
})

it('bypass skips rules and confirmations but preserves hard boundaries and plan overrides', () => {
  const e = engine({ ask: ['Bash(*)'], deny: ['Edit'] }, 'bypass')
  for (const a of [cmd('npm run build'), write('src/a.ts'), write('.git/config'), read('../outside/secret'), { kind: 'tool', name: 'mcp__example' } as const])
    expect(e.check(a).type).toBe('allow')
  expect(e.check(write('../outside/x')).type).toBe('deny')
  expect(e.check(read('../home/.hesperix/credentials.json')).type).toBe('deny')
  expect(e.check(write('src/a.ts'), { mode: 'plan' }).type).toBe('deny')
  expect(e.at(root, root).mode).toBe('bypass')
})
