import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const hook = join(import.meta.dir, '../claude/hooks/worktree-create.sh')
const fakeWt = join(import.meta.dir, 'fixtures/worktree-create/fake-wt.sh')

let tmp: string
let home: string
let bin: string
let repo: string
let wts: string

function which(name: string) {
  const path = Bun.which(name)
  if (!path) throw new Error(`${name} not found on PATH`)
  return path
}

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args], { env: baseEnv() })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

function baseEnv(): Record<string, string> {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    PATH: `${bin}:/usr/bin:/bin`,
    TMPDIR: tmp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  }
}

function runHook(input: unknown, env: Record<string, string> = {}) {
  const stdin = typeof input === 'string' ? input : JSON.stringify(input)
  const result = Bun.spawnSync(['bash', hook], { env: { ...baseEnv(), ...env }, stdin: Buffer.from(stdin) })
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

const request = (name: string, sessionId = 'sess-1') => ({
  hook_event_name: 'WorktreeCreate',
  session_id: sessionId,
  cwd: repo,
  name,
})

function sessionBinding(path: string) {
  const result = Bun.spawnSync(['git', '-C', path, 'config', '--worktree', '--get', 'claude.sessionId'], { env: baseEnv() })
  return result.stdout.toString().trim()
}

function markers() {
  const dir = join(repo, '.git/claude-worktree-create')
  return existsSync(dir) ? readdirSync(dir) : []
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-create-hook-test-')))
  home = join(tmp, 'home')
  bin = join(tmp, 'bin')
  repo = join(tmp, 'repo')
  wts = join(tmp, 'wts')
  mkdirSync(join(home, '.config/worktrunk'), { recursive: true })
  mkdirSync(bin)
  for (const name of ['jq', 'git']) symlinkSync(which(name), join(bin, name))
  git(tmp, 'init', '-q', '-b', 'main', repo)
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
})

afterEach(() => {
  rmSync(tmp, { force: true, recursive: true })
})

describe('with worktrunk', () => {
  const hookRan = (path: string) => join(git(path, 'rev-parse', '--path-format=absolute', '--git-dir'), 'wt-hook-ran')

  beforeEach(() => {
    symlinkSync(which('wt'), join(bin, 'wt'))
    writeFileSync(
      join(home, '.config/worktrunk/config.toml'),
      [
        'worktree-path = "{{ repo_path }}/../wts/{{ branch | sanitize }}"',
        '[pre-start]',
        `mark = "echo ran > \\"$(git rev-parse --git-path wt-hook-ran)\\"; [ ! -e '${join(tmp, 'fail-pre-start')}' ] || exit 7"`,
        '',
      ].join('\n'),
    )
  })

  test('a new name yields one absolute path of a ready worktree on its branch, bound to the session', () => {
    const result = runHook(request('feat-a'))

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(`${join(wts, 'feat-a')}\n`)
    expect(git(join(wts, 'feat-a'), 'symbolic-ref', 'HEAD')).toBe('refs/heads/feat-a')
    expect(readFileSync(hookRan(join(wts, 'feat-a')), 'utf8')).toBe('ran\n')
    expect(sessionBinding(join(wts, 'feat-a'))).toBe('sess-1')
    expect(markers()).toEqual([])
  })

  test('a repeated call returns the same tree without rerunning setup and keeps user data', () => {
    runHook(request('feat-a'))
    const tree = join(wts, 'feat-a')
    rmSync(hookRan(tree))
    writeFileSync(join(tree, 'notes.txt'), 'user data\n')

    const result = runHook(request('feat-a', 'sess-2'))

    expect(result).toEqual({ exitCode: 0, stdout: `${tree}\n`, stderr: '' })
    expect(existsSync(hookRan(tree))).toBe(false)
    expect(readFileSync(join(tree, 'notes.txt'), 'utf8')).toBe('user data\n')
    expect(sessionBinding(tree)).toBe('sess-2')
  })

  test('a failed pre-start keeps the partial tree, passes the wt status and diagnostics, and prints no path', () => {
    writeFileSync(join(tmp, 'fail-pre-start'), '')

    const result = runHook(request('feat-b'))

    expect(result.exitCode).toBe(4)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('pre-start user:mark failed (exit code 7)')
    expect(result.stderr).toContain(`partial worktree is kept as is`)
    expect(existsSync(join(wts, 'feat-b'))).toBe(true)
    expect(sessionBinding(join(wts, 'feat-b'))).toBe('')
    expect(markers()).toHaveLength(1)
  })

  test('a retry after a failed pre-start refuses the partial tree and keeps its data', () => {
    writeFileSync(join(tmp, 'fail-pre-start'), '')
    runHook(request('feat-b'))
    rmSync(join(tmp, 'fail-pre-start'))
    writeFileSync(join(wts, 'feat-b', 'draft.txt'), 'keep me\n')

    const result = runHook(request('feat-b'))

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(`worktree '${join(wts, 'feat-b')}' was left partial`)
    expect(readFileSync(join(wts, 'feat-b', 'draft.txt'), 'utf8')).toBe('keep me\n')
    expect(markers()).toHaveLength(1)
  })

  test('a partial tree becomes usable after the documented recovery', () => {
    writeFileSync(join(tmp, 'fail-pre-start'), '')
    runHook(request('feat-b'))
    rmSync(join(tmp, 'fail-pre-start'))
    for (const marker of markers()) rmSync(join(repo, '.git/claude-worktree-create', marker))

    const result = runHook(request('feat-b'))

    expect(result).toEqual({ exitCode: 0, stdout: `${join(wts, 'feat-b')}\n`, stderr: '' })
  })

  test('a registered worktree whose directory is gone fails without printing a path', () => {
    runHook(request('feat-a'))
    rmSync(join(wts, 'feat-a'), { recursive: true })

    const result = runHook(request('feat-a'))

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('the directory is gone')
  })

  test('an existing branch without a worktree gets a tree on that branch with its commits', () => {
    git(repo, 'branch', 'feat-c')
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'main moves on')
    const branchHead = git(repo, 'rev-parse', 'feat-c')

    const result = runHook(request('feat-c'))

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(`${join(wts, 'feat-c')}\n`)
    expect(git(join(wts, 'feat-c'), 'rev-parse', 'HEAD')).toBe(branchHead)
    expect(git(join(wts, 'feat-c'), 'symbolic-ref', 'HEAD')).toBe('refs/heads/feat-c')
  })
})

describe('with a scripted wt', () => {
  let calls: string

  const scripted = (mode: string) => ({ FAKE_WT_MODE: mode, FAKE_WT_ROOT: wts, FAKE_WT_CALLS: calls })

  beforeEach(() => {
    calls = join(tmp, 'wt-calls')
    symlinkSync(fakeWt, join(bin, 'wt'))
  })

  test('single-line JSON on stdout is used and JSON on stderr is ignored', () => {
    const result = runHook(request('feat-a'), scripted('single'))

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(`${join(wts, 'feat-a')}\n`)
    expect(result.stderr).toContain('"path":"/decoy/from-stderr"')
    expect(readFileSync(calls, 'utf8')).toBe('create=1 branch=feat-a\n')
  })

  test('multi-line JSON on stdout is consumed whole', () => {
    const result = runHook(request('feat-a'), scripted('multi'))

    expect(result).toEqual({ exitCode: 0, stdout: `${join(wts, 'feat-a')}\n`, stderr: '' })
    expect(markers()).toEqual([])
  })

  test('a branch that exists is switched to, not created', () => {
    git(repo, 'branch', 'feat-a')

    const result = runHook(request('feat-a'), scripted('multi'))

    expect(result.exitCode).toBe(0)
    expect(readFileSync(calls, 'utf8')).toBe('create=0 branch=feat-a\n')
  })

  test.each([
    ['invalid', 'wt stdout is not a JSON object'],
    ['truncated', 'wt stdout is not a JSON object'],
    ['no-path', "wt JSON has no 'path'"],
    ['missing-dir', `worktree directory '${'<wts>'}/nowhere' does not exist`],
    ['relative', "worktree path 'wts/feat-a' is not absolute"],
    ['wrong-branch', "wt JSON reports branch 'feat-a-other', expected 'feat-a'"],
    ['head-mismatch', "is on 'refs/heads/feat-a-other', expected refs/heads/feat-a"],
  ])('a %s response fails explicitly and keeps the tree marked as not ready', (mode, message) => {
    const result = runHook(request('feat-a'), scripted(mode))

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(message.replace('<wts>', wts))
    expect(markers()).toHaveLength(1)
  })

  test('raw invalid output and wt diagnostics reach stderr', () => {
    const result = runHook(request('feat-a'), scripted('invalid'))

    expect(result.stderr).toContain('fake-wt diagnostic')
    expect(result.stderr).toContain('Created worktree, not JSON')
  })

  test('a wt failure before any tree keeps its status and diagnostics', () => {
    const result = runHook(request('feat-a'), scripted('fail-before'))

    expect(result.exitCode).toBe(3)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('fake-wt: pre-switch failed')
    expect(result.stderr).toContain('wt exited with status 3 without creating a worktree')
  })

  test('a wt failure after creating a tree keeps its status and refuses the tree on retry', () => {
    const first = runHook(request('feat-a'), scripted('fail-after'))
    const retry = runHook(request('feat-a'), scripted('multi'))

    expect(first.exitCode).toBe(4)
    expect(first.stdout).toBe('')
    expect(first.stderr).toContain('fake-wt: pre-start failed')
    expect(retry.exitCode).toBe(1)
    expect(retry.stdout).toBe('')
    expect(retry.stderr).toContain('was left partial')
    expect(readFileSync(calls, 'utf8')).toBe('create=1 branch=feat-a\n')
  })

  test.each([
    ['stdin that is not JSON', 'not json', "stdin is not a JSON object"],
    ['a missing name', { cwd: '<repo>' }, "missing 'name'"],
    ['a missing cwd', { name: 'feat-a' }, "missing 'cwd'"],
    ['a cwd that does not exist', { name: 'feat-a', cwd: '<tmp>/absent' }, 'is not a directory'],
    ['a cwd outside git', { name: 'feat-a', cwd: '<tmp>' }, 'is not inside a git repository'],
    ['an invalid branch name', { name: 'bad..name', cwd: '<repo>' }, 'is not a valid branch name'],
  ])('%s fails before wt runs', (_, input, message) => {
    const resolved =
      typeof input === 'string' ? input : JSON.parse(JSON.stringify(input).replaceAll('<repo>', repo).replaceAll('<tmp>', tmp))

    const result = runHook(resolved, scripted('multi'))

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(message)
    expect(existsSync(calls)).toBe(false)
  })
})
