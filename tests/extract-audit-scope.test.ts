import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { AUDIT_THRESHOLD, SNAPSHOT_ROOT, writeSnapshot } from '../.apm/skills/extract/scripts/audit-scope'

const skills = resolve(import.meta.dir, '..', '.apm', 'skills')
const script = join(skills, 'extract', 'scripts', 'audit-scope.ts')
const historyLint = join(skills, 'extract', 'scripts', 'history-lint.ts')

let repo: string
let scratch: string[]

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'audit-scope-repo-'))
  scratch = [repo]
  sh('init', '-q', '-b', 'main')
  sh('config', 'user.email', 'me@example.test')
  sh('config', 'user.name', 'Me')
  sh('config', 'commit.gpgsign', 'false')
  write('README.md', 'seed\n')
  commit('chore: seed', 'README.md')
})

afterEach(() => {
  for (const dir of scratch) rmSync(dir, { force: true, recursive: true })
})

function sh(...args: string[]): string {
  const result = Bun.spawnSync(['git', '-C', repo, ...args], { stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.toString()
}

function write(path: string, text: string | Uint8Array): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  writeFileSync(join(repo, path), text)
}

function lines(count: number, prefix = 'line'): string {
  return Array.from({ length: count }, (_, index) => `${prefix} ${index}`).join('\n') + '\n'
}

function commit(subject: string, ...paths: string[]): string {
  sh('add', '-A', '--', ...paths)
  sh('commit', '-q', '-m', subject)
  return head()
}

function head(): string {
  return sh('rev-parse', 'HEAD').trim()
}

function asOther(fn: () => void): void {
  sh('config', 'user.email', 'other@example.test')
  fn()
  sh('config', 'user.email', 'me@example.test')
}

function scope(args: string[], paths: string[]) {
  const result = Bun.spawnSync(['bun', script, '--repo', repo, ...args, '--', ...paths], { stderr: 'pipe' })
  const output = result.stdout.toString()
  if (result.exitCode === 0) {
    const parsed = JSON.parse(output)
    if (parsed.snapshot) scratch.push(parsed.snapshot)
    return { ok: true as const, code: 0, value: parsed, error: '' }
  }
  return { ok: false as const, code: result.exitCode, value: null, error: result.stderr.toString() }
}

test('threshold lives in one constant and is inclusive', () => {
  expect(AUDIT_THRESHOLD).toEqual({ documents: 3, lines: 100 })
})

test('two documents under 100 lines stay small, a third document triggers the audit', () => {
  const before = head()
  write('a.md', lines(40))
  write('b.md', lines(59))
  commit('docs: two', 'a.md', 'b.md')
  const small = scope(['--before', before, '--subject', 'docs: two'], ['a.md', 'b.md'])
  expect(small.value).toMatchObject({ audit: false, documents: 2, lines: 99 })

  const again = head()
  write('c.md', lines(1))
  write('d.md', lines(1))
  write('e.mdx', lines(1))
  commit('docs: three', 'c.md', 'd.md', 'e.mdx')
  expect(scope(['--before', again, '--subject', 'docs: three'], ['c.md', 'd.md', 'e.mdx']).value).toMatchObject({ audit: true, documents: 3, lines: 3 })
})

test('one document with 100 changed lines triggers the audit, 99 does not', () => {
  const before = head()
  write('one.md', lines(99))
  commit('docs: 99', 'one.md')
  expect(scope(['--before', before, '--subject', 'docs: 99'], ['one.md']).value).toMatchObject({ audit: false, lines: 99 })

  const next = head()
  write('one.md', lines(99).replace('line 0\n', 'changed 0\n'))
  write('two.md', lines(98))
  commit('docs: 100', 'one.md', 'two.md')
  expect(scope(['--before', next, '--subject', 'docs: 100'], ['one.md', 'two.md']).value).toMatchObject({ audit: true, documents: 2, lines: 100 })
})

test('binary and non-document files are ignored and do not count', () => {
  const before = head()
  write('code.ts', lines(500))
  write('image.md', new Uint8Array([0, 1, 2, 3, 0, 255]))
  write('notes.MD', lines(5))
  commit('chore: mixed', 'code.ts', 'image.md', 'notes.MD')
  const result = scope(['--before', before, '--subject', 'chore: mixed'], ['code.ts', 'image.md', 'notes.MD'])
  expect(result.value).toMatchObject({ audit: false, documents: 1, lines: 5 })
  expect(result.value.ignored.sort()).toEqual(['code.ts', 'image.md'])
})

test('spaces, Cyrillic, renames and deletions are reported by path', () => {
  write('старое имя.md', lines(10))
  write('gone.md', lines(3))
  commit('docs: base', 'старое имя.md', 'gone.md')
  const before = head()
  mkdirSync(join(repo, 'новая папка'), { recursive: true })
  renameSync(join(repo, 'старое имя.md'), join(repo, 'новая папка', 'новое имя.md'))
  rmSync(join(repo, 'gone.md'))
  write('с пробелом.md', lines(2, 'fresh'))
  commit('docs: move', 'старое имя.md', 'новая папка/новое имя.md', 'gone.md', 'с пробелом.md')
  const result = scope(['--before', before, '--subject', 'docs: move', '--snapshot'], ['старое имя.md', join(repo, 'новая папка', 'новое имя.md'), 'gone.md', 'с пробелом.md'])
  expect(result.ok).toBe(true)
  expect(result.value.targets).toEqual(expect.arrayContaining([
    { path: 'новая папка/новое имя.md', from: 'старое имя.md', status: 'R', added: 0, deleted: 0 },
    { path: 'с пробелом.md', status: 'A', added: 2, deleted: 0 },
  ]))
  expect(result.value.deleted).toEqual([{ path: 'gone.md', status: 'D', added: 0, deleted: 3 }])
  expect(result.value).toMatchObject({ audit: true, documents: 3, lines: 5 })
  expect(readFileSync(join(result.value.snapshot, 'новая папка', 'новое имя.md'), 'utf8')).toBe(lines(10))
})

test('a moved HEAD, foreign commits and dirty files do not leak into the scope', () => {
  const before = head()
  write('mine.md', lines(30))
  const mine = commit('docs: mine', 'mine.md')
  asOther(() => {
    write('theirs.md', lines(300))
    commit('docs: mine', 'theirs.md')
  })
  write('foreign-mine.md', lines(300))
  commit('docs: other session', 'foreign-mine.md')
  write('mine.md', lines(400, 'dirty'))
  write('untracked.md', lines(400))

  const result = scope(['--before', before, '--subject', 'docs: mine', '--snapshot'], ['mine.md'])
  expect(result.value).toMatchObject({ sha: mine, audit: false, documents: 1, lines: 30 })

  const forced = scope(['--before', before, '--subject', 'docs: mine', '--snapshot'], ['mine.md', 'theirs.md'])
  expect(forced.value.sha).toBe(mine)
})

test('ambiguous or missing commits are refused instead of guessed', () => {
  const before = head()
  write('x.md', lines(1))
  commit('docs: same', 'x.md')
  write('x.md', lines(2))
  commit('docs: same', 'x.md')
  const ambiguous = scope(['--before', before, '--subject', 'docs: same'], ['x.md'])
  expect(ambiguous.code).toBe(1)
  expect(ambiguous.error).toContain('ambiguous')

  const missing = scope(['--before', head(), '--subject', 'docs: same'], ['x.md'])
  expect(missing.code).toBe(1)
  expect(missing.error).toContain('no commit')
})

test('a commit that touches paths outside the explicit list is rejected', () => {
  const before = head()
  write('ours.md', lines(5))
  write('extra.md', lines(5))
  const sha = commit('docs: wide', 'ours.md', 'extra.md')
  expect(scope(['--before', before, '--subject', 'docs: wide'], ['ours.md']).code).toBe(1)
  expect(scope(['--sha', sha], ['ours.md']).code).toBe(1)
  expect(scope(['--sha', sha], ['ours.md', 'extra.md']).value).toMatchObject({ sha, documents: 2 })
})

test('--sha refuses a foreign author and a merge commit', () => {
  let foreign = ''
  asOther(() => {
    write('f.md', lines(5))
    foreign = commit('docs: foreign', 'f.md')
  })
  expect(scope(['--sha', foreign], ['f.md']).error).toContain('single-parent commit by me@example.test')

  sh('checkout', '-q', '-b', 'side')
  write('side.md', lines(5))
  commit('docs: side', 'side.md')
  sh('checkout', '-q', 'main')
  write('main.md', lines(5))
  commit('docs: main', 'main.md')
  sh('merge', '-q', '--no-ff', '-m', 'merge side', 'side')
  expect(scope(['--sha', head()], ['side.md', 'main.md']).code).toBe(1)
})

test('a base that is no longer an ancestor of HEAD is refused', () => {
  write('a.md', lines(5))
  const lost = commit('docs: a', 'a.md')
  sh('reset', '-q', '--hard', 'HEAD~1')
  write('b.md', lines(5))
  commit('docs: b', 'b.md')
  expect(scope(['--before', lost, '--subject', 'docs: b'], ['b.md']).error).toContain('not an ancestor')
})

test('paths outside the repository and missing arguments are usage errors', () => {
  expect(scope(['--sha', head()], ['/etc/hosts']).error).toContain('outside the repository')
  const result = Bun.spawnSync(['bun', script, '--repo', repo, '--before', head()], { stderr: 'pipe' })
  expect(result.exitCode).toBe(2)
})

test('smoke: snapshot at the SHA feeds history-lint while the worktree has moved on', () => {
  const before = head()
  write('business-spec/a.md', '---\ntype: business-spec\n---\nРаньше счёт закрывал плательщик.\n')
  write('business-spec/b.md', '---\ntype: business-spec\n---\nСчёт закрывает бухгалтер.\n')
  write('analysis/c.md', '---\ntype: analysis\n---\nРаньше думали иначе.\n')
  commit('docs: specs', 'business-spec/a.md', 'business-spec/b.md', 'analysis/c.md')
  write('business-spec/b.md', '---\ntype: business-spec\n---\nРаньше было по-другому.\n')

  const result = scope(['--before', before, '--subject', 'docs: specs', '--snapshot'], ['business-spec/a.md', 'business-spec/b.md', 'analysis/c.md'])
  expect(result.value.audit).toBe(true)
  expect(existsSync(join(result.value.snapshot, 'analysis', 'c.md'))).toBe(true)
  const lint = Bun.spawnSync(['bun', historyLint, result.value.snapshot], { stderr: 'pipe' })
  const report = lint.stdout.toString()
  expect(lint.exitCode).toBe(1)
  expect(report).toContain('business-spec/a.md')
  expect(report).not.toContain('business-spec/b.md')
  expect(report).toContain('пропущено history-allowed: 1, HIGH-маркеров: 1')
})

test('small extract leaves no snapshot behind', () => {
  const before = head()
  write('tiny.md', lines(3))
  commit('docs: tiny', 'tiny.md')
  expect(scope(['--before', before, '--subject', 'docs: tiny', '--snapshot'], ['tiny.md']).value.snapshot).toBeNull()
})

function cleanup(path: string, sha: string) {
  return Bun.spawnSync(['bun', script, '--cleanup', path, '--sha', sha], { stderr: 'pipe' })
}

test('the snapshot is a private directory under /tmp and cleanup removes only it', () => {
  const before = head()
  write('a.md', lines(100))
  const sha = commit('docs: big', 'a.md')
  const { snapshot } = scope(['--before', before, '--subject', 'docs: big', '--snapshot'], ['a.md']).value
  expect(dirname(snapshot)).toBe(SNAPSHOT_ROOT)
  expect(statSync(snapshot).mode & 0o777).toBe(0o700)

  const decoy = mkdtempSync(join(tmpdir(), `doc-lint-${sha.slice(0, 12)}-`))
  scratch.push(decoy)
  expect(cleanup(decoy, sha).exitCode).toBe(SNAPSHOT_ROOT === tmpdir() ? 0 : 1)
  expect(cleanup(repo, sha).exitCode).toBe(1)
  expect(existsSync(repo)).toBe(true)
  expect(cleanup(snapshot, 'f'.repeat(40)).exitCode).toBe(1)
  expect(cleanup(snapshot, sha).exitCode).toBe(0)
  expect(existsSync(snapshot)).toBe(false)
  expect(cleanup(snapshot, sha).stdout.toString()).toContain('already gone')
})

test('a failing snapshot removes the directory it created', () => {
  const sha = head()
  const prefix = `doc-lint-${sha.slice(0, 12)}-`
  const leftovers = () => readdirSync(SNAPSHOT_ROOT).filter((name) => name.startsWith(prefix))
  expect(leftovers()).toEqual([])
  expect(() => writeSnapshot(repo, sha, [{ path: 'README.md' }, { path: 'missing.md' }])).toThrow('missing.md')
  expect(leftovers()).toEqual([])
})
