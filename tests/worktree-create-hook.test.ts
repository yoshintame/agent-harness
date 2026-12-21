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

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args], { env: baseEnv() })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

function hookStdin(input: unknown) {
  return Buffer.from(typeof input === 'string' ? input : JSON.stringify(input))
}

function runHook(input: unknown, env: Record<string, string> = {}) {
  const result = Bun.spawnSync(['bash', hook], { env: { ...baseEnv(), ...env }, stdin: hookStdin(input) })
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

function startHook(input: unknown, env: Record<string, string> = {}) {
  const proc = Bun.spawn(['bash', hook], {
    env: { ...baseEnv(), ...env },
    stdin: hookStdin(input),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const done = (async () => {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { exitCode, stdout, stderr }
  })()
  return { proc, done }
}

async function waitFor(check: () => boolean, what: string) {
  const deadline = Date.now() + 10_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(25)
  }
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

function pendingMarker(path: string) {
  return join(git(path, 'rev-parse', '--path-format=absolute', '--git-dir'), 'claude-worktree-pending')
}

function intents() {
  const dir = join(repo, '.git/claude-worktree-create')
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.pending')) : []
}

function lockFile(name: string) {
  const hash = Bun.spawnSync(['git', 'hash-object', '--stdin'], { stdin: Buffer.from(name) }).stdout.toString().trim()
  return join(repo, '.git/claude-worktree-create', `${hash}.lock`)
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
        `mark = "echo ran >> \\"$(git rev-parse --git-path wt-hook-ran)\\"; [ ! -e '${join(tmp, 'slow-pre-start')}' ] || sleep 1; [ ! -e '${join(tmp, 'fail-pre-start')}' ] || exit 7"`,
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
    expect(existsSync(pendingMarker(join(wts, 'feat-a')))).toBe(false)
    expect(intents()).toEqual([])
  })

  test('a repeated call returns the same tree without rerunning setup and keeps user data', () => {
    runHook(request('feat-a'))
    const tree = join(wts, 'feat-a')
    writeFileSync(join(tree, 'notes.txt'), 'user data\n')

    const result = runHook(request('feat-a', 'sess-2'))

    expect(result).toEqual({ exitCode: 0, stdout: `${tree}\n`, stderr: '' })
    expect(readFileSync(hookRan(tree), 'utf8')).toBe('ran\n')
    expect(readFileSync(join(tree, 'notes.txt'), 'utf8')).toBe('user data\n')
    expect(sessionBinding(tree)).toBe('sess-2')
  })

  test('parallel calls for one name run setup once and both get the ready tree', async () => {
    writeFileSync(join(tmp, 'slow-pre-start'), '')

    const results = await Promise.all([startHook(request('feat-a')).done, startHook(request('feat-a')).done])

    for (const result of results) {
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe(`${join(wts, 'feat-a')}\n`)
    }
    expect(readFileSync(hookRan(join(wts, 'feat-a')), 'utf8')).toBe('ran\n')
    expect(intents()).toEqual([])
  })

  test('background post-start hooks do not hold the creation lock', () => {
    writeFileSync(join(home, '.config/worktrunk/config.toml'), `${readFileSync(join(home, '.config/worktrunk/config.toml'), 'utf8')}[post-start]\nlinger = "sleep 5"\n`)
    runHook(request('feat-a'))

    const result = runHook(request('feat-a'), { WORKTREE_CREATE_LOCK_TIMEOUT: '1' })

    expect(result).toEqual({ exitCode: 0, stdout: `${join(wts, 'feat-a')}\n`, stderr: '' })
  })

  test('a failed pre-start keeps the partial tree, passes the wt status and diagnostics, and prints no path', () => {
    writeFileSync(join(tmp, 'fail-pre-start'), '')

    const result = runHook(request('feat-b'))
    const tree = join(wts, 'feat-b')

    expect(result.exitCode).toBe(4)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('pre-start user:mark failed (exit code 7)')
    expect(result.stderr).toContain(`worktree '${tree}' for 'feat-b' is not ready: wt exited with status 4`)
    expect(readFileSync(pendingMarker(tree), 'utf8')).toBe('wt exited with status 4\n')
    expect(sessionBinding(tree)).toBe('')
    expect(intents()).toEqual([])
  })

  test('a retry after a failed pre-start refuses the partial tree, names its marker and keeps its data', () => {
    writeFileSync(join(tmp, 'fail-pre-start'), '')
    runHook(request('feat-b'))
    rmSync(join(tmp, 'fail-pre-start'))
    const tree = join(wts, 'feat-b')
    writeFileSync(join(tree, '.env'), 'SECRET=local\n')

    const result = runHook(request('feat-b'))

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(`worktree '${tree}' for 'feat-b' is not ready: wt exited with status 4`)
    expect(result.stderr).toContain(`then delete '${pendingMarker(tree)}' to use it`)
    expect(readFileSync(join(tree, '.env'), 'utf8')).toBe('SECRET=local\n')
    expect(readFileSync(hookRan(tree), 'utf8')).toBe('ran\n')
  })

  test('deleting the named marker makes a partial tree usable', () => {
    writeFileSync(join(tmp, 'fail-pre-start'), '')
    runHook(request('feat-b'))
    rmSync(pendingMarker(join(wts, 'feat-b')))

    const result = runHook(request('feat-b'))

    expect(result).toEqual({ exitCode: 0, stdout: `${join(wts, 'feat-b')}\n`, stderr: '' })
  })

  test('a partial tree removed and recreated by hand leaves no stale marker', () => {
    writeFileSync(join(tmp, 'fail-pre-start'), '')
    runHook(request('feat-b'))
    rmSync(join(tmp, 'fail-pre-start'))
    git(repo, 'worktree', 'remove', '--force', join(wts, 'feat-b'))
    git(repo, 'worktree', 'add', '-q', join(wts, 'feat-b'), 'feat-b')

    const result = runHook(request('feat-b'))

    expect(result).toEqual({ exitCode: 0, stdout: `${join(wts, 'feat-b')}\n`, stderr: '' })
  })

  test('a registered worktree whose directory is gone fails without printing a path', () => {
    runHook(request('feat-a'))
    rmSync(join(wts, 'feat-a'), { recursive: true })

    const result = runHook(request('feat-a'))

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(`registered at '${join(wts, 'feat-a')}', but the directory is gone`)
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
  let pidFile: string

  const scripted = (mode: string) => ({
    FAKE_WT_MODE: mode,
    FAKE_WT_ROOT: wts,
    FAKE_WT_CALLS: calls,
    FAKE_WT_PIDFILE: pidFile,
  })
  const callLog = () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '')

  beforeEach(() => {
    calls = join(tmp, 'wt-calls')
    pidFile = join(tmp, 'wt-pid')
    symlinkSync(fakeWt, join(bin, 'wt'))
  })

  test('single-line JSON on stdout is used and JSON on stderr is ignored', () => {
    const result = runHook(request('feat-a'), scripted('single'))

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(`${join(wts, 'feat-a')}\n`)
    expect(result.stderr).toContain('"path":"/decoy/from-stderr"')
    expect(callLog()).toBe('create=1 branch=feat-a\n')
  })

  test('multi-line JSON on stdout is consumed whole', () => {
    const result = runHook(request('feat-a'), scripted('multi'))

    expect(result).toEqual({ exitCode: 0, stdout: `${join(wts, 'feat-a')}\n`, stderr: '' })
    expect(intents()).toEqual([])
  })

  test('a branch that exists is switched to, not created', () => {
    git(repo, 'branch', 'feat-a')

    const result = runHook(request('feat-a'), scripted('multi'))

    expect(result.exitCode).toBe(0)
    expect(callLog()).toBe('create=0 branch=feat-a\n')
  })

  test.each([
    ['invalid', 'wt stdout is not a JSON object'],
    ['truncated', 'wt stdout is not a JSON object'],
    ['no-path', "wt JSON has no 'path'"],
    ['relative', "path 'wts/feat-a' is not absolute"],
    ['subdir', "wt JSON path '<wts>/feat-a/sub' differs from the registered worktree '<wts>/feat-a'"],
  ])('a %s response over a created tree fails and marks that tree not ready', (mode, template) => {
    const reason = template.replaceAll('<wts>', wts)
    const result = runHook(request('feat-a'), scripted(mode))
    const retry = runHook(request('feat-a'), scripted('multi'))

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(`is not ready: ${reason}`)
    expect(readFileSync(pendingMarker(join(wts, 'feat-a')), 'utf8')).toBe(`${reason}\n`)
    expect(intents()).toEqual([])
    expect(retry.exitCode).toBe(1)
    expect(retry.stdout).toBe('')
    expect(callLog()).toBe('create=1 branch=feat-a\n')
  })

  test.each([
    ['missing-dir', `wt JSON path '<wts>/nowhere' is not a registered worktree of branch 'feat-a'`],
    ['wrong-branch', "wt JSON reports branch 'feat-a-other', expected 'feat-a'"],
    ['head-mismatch', `wt JSON path '<wts>/feat-a' is not a registered worktree of branch 'feat-a'`],
  ])('a %s response without a tree of the branch fails and leaves no marker', (mode, reason) => {
    const result = runHook(request('feat-a'), scripted(mode))

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(`${reason.replace('<wts>', wts)}; no worktree of branch 'feat-a' exists`)
    expect(intents()).toEqual([])
  })

  test('raw invalid output and wt diagnostics reach stderr', () => {
    const result = runHook(request('feat-a'), scripted('invalid'))

    expect(result.stderr).toContain('fake-wt diagnostic')
    expect(result.stderr).toContain('wt stdout:\nCreated worktree, not JSON\n')
  })

  test('a wt failure that claims a path without creating a tree keeps its status and allows a retry', () => {
    const first = runHook(request('feat-a'), scripted('fail-before'))
    const firstIntents = intents()
    const retry = runHook(request('feat-a'), scripted('multi'))

    expect(first.exitCode).toBe(3)
    expect(first.stdout).toBe('')
    expect(first.stderr).toContain('fake-wt: pre-switch failed')
    expect(first.stderr).toContain(`wt stdout:\n{"action":"created","branch":"feat-a","path":"${join(wts, 'feat-a')}"}`)
    expect(first.stderr).toContain("wt exited with status 3; no worktree of branch 'feat-a' exists")
    expect(firstIntents).toEqual([])
    expect(retry).toEqual({ exitCode: 0, stdout: `${join(wts, 'feat-a')}\n`, stderr: '' })
    expect(intents()).toEqual([])
  })

  test('a wt failure after creating a tree keeps its status and refuses the tree on retry', () => {
    const first = runHook(request('feat-a'), scripted('fail-after'))
    const retry = runHook(request('feat-a'), scripted('multi'))

    expect(first.exitCode).toBe(4)
    expect(first.stdout).toBe('')
    expect(first.stderr).toContain('fake-wt: pre-start failed')
    expect(retry.exitCode).toBe(1)
    expect(retry.stdout).toBe('')
    expect(retry.stderr).toContain('is not ready: wt exited with status 4')
    expect(callLog()).toBe('create=1 branch=feat-a\n')
  })

  test('a wt failure with no JSON is checked against the real registration', () => {
    const result = runHook(request('feat-a'), scripted('fail-after-silent'))

    expect(result.exitCode).toBe(4)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('wt stdout:\nfake-wt: stdout diagnostic\n')
    expect(result.stderr).toContain(`worktree '${join(wts, 'feat-a')}' for 'feat-a' is not ready: wt exited with status 4`)
    expect(existsSync(pendingMarker(join(wts, 'feat-a')))).toBe(true)
  })

  test('parallel calls for one name create once and both get the ready tree', async () => {
    const env = { ...scripted('slow'), FAKE_WT_DELAY: '1' }

    const results = await Promise.all([startHook(request('feat-a'), env).done, startHook(request('feat-a'), env).done])

    for (const result of results) expect(result).toEqual({ exitCode: 0, stdout: `${join(wts, 'feat-a')}\n`, stderr: '' })
    expect(callLog()).toBe('create=1 branch=feat-a\n')
    expect(intents()).toEqual([])
  })

  test('a call that cannot get the lock in time fails without running wt', async () => {
    mkdirSync(join(repo, '.git/claude-worktree-create'))
    const holder = Bun.spawn(
      ['perl', '-MFcntl=:flock', '-e', 'open(my $fh, ">>", $ARGV[0]) or die; flock($fh, LOCK_EX) or die; $| = 1; print "locked\\n"; sleep 30', lockFile('feat-a')],
      { stdout: 'pipe' },
    )
    const reader = holder.stdout.getReader()
    await reader.read()

    const result = runHook(request('feat-a'), { ...scripted('multi'), WORKTREE_CREATE_LOCK_TIMEOUT: '0.3' })
    holder.kill('SIGKILL')

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain("another WorktreeCreate call for 'feat-a' is still running")
    expect(callLog()).toBe('')
  })

  test('a call killed after wt created the tree leaves it refused on retry', async () => {
    const { proc } = startHook(request('feat-a'), scripted('hang-after-tree'))
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 'the scripted wt')
    proc.kill('SIGKILL')
    process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL')
    await proc.exited

    const retry = runHook(request('feat-a'), scripted('multi'))

    expect(retry.exitCode).toBe(1)
    expect(retry.stdout).toBe('')
    expect(retry.stderr).toContain(`worktree '${join(wts, 'feat-a')}' for 'feat-a' is not ready: an earlier creation was interrupted`)
    expect(existsSync(pendingMarker(join(wts, 'feat-a')))).toBe(true)
    expect(intents()).toEqual([])
    expect(callLog()).toBe('create=1 branch=feat-a\n')
  })

  test('a call killed before wt created a tree lets the retry create it', async () => {
    const { proc } = startHook(request('feat-a'), scripted('hang-before-tree'))
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 'the scripted wt')
    proc.kill('SIGKILL')
    process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL')
    await proc.exited

    const retry = runHook(request('feat-a'), scripted('multi'))

    expect(retry).toEqual({ exitCode: 0, stdout: `${join(wts, 'feat-a')}\n`, stderr: '' })
    expect(intents()).toEqual([])
    expect(callLog()).toBe('create=1 branch=feat-a\ncreate=1 branch=feat-a\n')
  })

  test('session binding waits out a briefly held config lock', async () => {
    runHook(request('feat-a', ''), scripted('multi'))
    writeFileSync(join(repo, '.git/config.lock'), '')
    setTimeout(() => rmSync(join(repo, '.git/config.lock')), 400)

    const result = await startHook(request('feat-a'), scripted('multi')).done

    expect(result).toEqual({ exitCode: 0, stdout: `${join(wts, 'feat-a')}\n`, stderr: '' })
    expect(sessionBinding(join(wts, 'feat-a'))).toBe('sess-1')
  })

  test('session binding fails explicitly when the config lock never clears', () => {
    runHook(request('feat-a', ''), scripted('multi'))
    writeFileSync(join(repo, '.git/config.lock'), '')

    const result = runHook(request('feat-a'), { ...scripted('multi'), WORKTREE_CREATE_CONFIG_ATTEMPTS: '3' })

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('could not lock config file')
    expect(result.stderr).toContain(`cannot enable extensions.worktreeConfig for '${join(wts, 'feat-a')}'`)
  })

  test('an enabled worktreeConfig is not rewritten, so a held shared config lock does not block binding', () => {
    runHook(request('feat-a'), scripted('multi'))
    writeFileSync(join(repo, '.git/config.lock'), '')

    const result = runHook(request('feat-a', 'sess-2'), { ...scripted('multi'), WORKTREE_CREATE_CONFIG_ATTEMPTS: '1' })

    expect(result).toEqual({ exitCode: 0, stdout: `${join(wts, 'feat-a')}\n`, stderr: '' })
    expect(sessionBinding(join(wts, 'feat-a'))).toBe('sess-2')
  })

  test('a failing git worktree list fails explicitly instead of creating a tree', () => {
    rmSync(join(bin, 'git'))
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\ncase " $* " in *" worktree list "*) echo 'fatal: listing failed' >&2; exit 128 ;; esac\nexec '${which('git')}' "$@"\n`,
      { mode: 0o755 },
    )

    const result = runHook(request('feat-a'), scripted('multi'))

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('fatal: listing failed')
    expect(result.stderr).toContain(`git worktree list failed in '${repo}'`)
    expect(callLog()).toBe('')
  })

  test.each([
    ['stdin that is not JSON', 'not json', 'stdin is not a JSON object'],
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
    expect(callLog()).toBe('')
  })
})
