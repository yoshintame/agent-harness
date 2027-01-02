import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

const SKILLS = resolve(import.meta.dir, '../../.apm/skills')
const ATOMIC = join(SKILLS, 'git-flow/scripts/git-commit-atomic')
const CONTEXT = join(SKILLS, 'git-flow/scripts/git-commit-context')
const FLOW = join(SKILLS, 'git-flow/scripts/git-flow.ts')
const AGENT_CONFIG = resolve(import.meta.dir, '../../claude/agent.gitconfig')
const NOTES = '[git]\nvia = "local"\nreview = false\nafter_commit = "land"\n'

let sandbox: string
let home: string
let clone: string
let worktree: string
let remote: string
let env: Record<string, string>

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'git-flow-')))
  home = join(sandbox, 'home')
  clone = join(sandbox, 'clone')
  worktree = join(sandbox, 'worktree')
  remote = join(sandbox, 'remote.git')
  mkdirSync(home)
  env = {
    PATH: String(process.env.PATH),
    TMPDIR: tmpdir(),
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: AGENT_CONFIG,
  }
  run('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(home, 'key'))
  write(
    join(home, '.config/git/config'),
    `[user]\n\tname = Test\n\temail = test@example.com\n\tsigningkey = ${join(home, 'key.pub')}\n[gpg]\n\tformat = ssh\n[commit]\n\tgpgsign = true\n[push]\n\tfollowTags = true\n[init]\n\tdefaultBranch = main\n[include]\n\tpath = ~/.gitconfig.local\n`,
  )
  write(join(home, '.gitconfig.local'), '[includeIf "gitdir:~/unsigned/"]\n\tpath = ~/unsigned.gitconfig\n')
  write(join(home, 'unsigned.gitconfig'), '[commit]\n\tgpgsign = false\n')
  createClone(clone)
})

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

function run(command: string, ...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync([command, ...args], { cwd: sandbox, env })
  return { code: exitCode, out: stdout.toString().trimEnd(), err: stderr.toString().trimEnd() }
}

function git(repo: string, ...args: string[]): string {
  const { code, out, err } = run('git', '-C', repo, ...args)
  if (code !== 0) throw new Error(err)
  return out
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function createClone(path: string): void {
  git(sandbox, 'init', '-q', path)
  commitFile(path, 'shared.txt', 'base\n')
}

function commitFile(repo: string, name: string, content: string): void {
  write(join(repo, name), content)
  git(repo, 'add', name)
  git(repo, 'commit', '-qm', `chore: ${name}`)
}

function addWorktree(): void {
  git(clone, 'worktree', 'add', '-q', '-b', 'feature', worktree)
}

function addRemote(): void {
  git(sandbox, 'clone', '-q', '--bare', clone, remote)
  git(clone, 'remote', 'add', 'origin', remote)
  git(clone, 'fetch', '-q', 'origin')
  git(clone, 'remote', 'set-head', 'origin', 'main')
}

function atomic(repo: string, name: string, content: string, ...flags: string[]) {
  write(join(repo, name), content)
  return run(ATOMIC, '-C', repo, ...flags, `feat: ${name}`, name)
}

function setConfig(text: string): void {
  commitFile(clone, '.agents/project.toml', text)
}

function moveBaseWhileSigning(times: number, subject = ''): void {
  const program = join(home, 'sign')
  write(join(home, 'moves'), 'x'.repeat(times))
  write(
    program,
    `#!/bin/bash\nleft=$(cat ${home}/moves)\nif [ -n "$left" ] && grep -q "${subject}" "\${@: -1}"; then\n  printf %s "\${left#x}" > ${home}/moves\n  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\n  echo "$left" > ${clone}/other.txt\n  git -C ${clone} add other.txt\n  git -C ${clone} -c commit.gpgsign=false commit -qm "move $left" >&2\nfi\nexec ssh-keygen "$@"\n`,
  )
  chmodSync(program, 0o755)
  git(clone, 'config', 'gpg.ssh.program', program)
}

function addWorktrees(names: string[]): string[] {
  return names.map((name) => {
    git(clone, 'worktree', 'add', '-q', '-b', name, join(sandbox, name))
    return join(sandbox, name)
  })
}

async function startCommit(tree: string, name = basename(tree)) {
  write(join(tree, `${name}.txt`), name)
  const { stdout, stderr, exited } = Bun.spawn([ATOMIC, '-C', tree, `feat: ${name}`, `${name}.txt`], { env, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([new Response(stdout).text(), new Response(stderr).text(), exited])
  return { code, out: out.trimEnd(), err: err.trimEnd() }
}

async function holdLandingWhileSigning() {
  const program = join(home, 'sign')
  write(program, `#!/bin/bash\nif grep -q "^Merge branch" "\${@: -1}" && mkdir ${home}/held 2>/dev/null; then\n  while [ ! -e ${home}/go ]; do sleep 0.05; done\nfi\nexec ssh-keygen "$@"\n`)
  chmodSync(program, 0o755)
  git(clone, 'config', 'gpg.ssh.program', program)
  const [holder, waiter] = addWorktrees(['holder', 'waiter'])
  write(join(holder!, 'holder.txt'), 'holder')
  git(holder!, 'add', '.')
  git(holder!, 'commit', '-qm', 'feat: holder')
  const landing = Bun.spawn(['bun', FLOW, '-C', holder!, 'land'], { env, stdout: 'ignore', stderr: 'ignore' })
  await appears(join(home, 'held'))
  return { landing, waiter: waiter! }
}

async function appears(path: string): Promise<void> {
  while (!existsSync(path)) await Bun.sleep(20)
}

async function joinsQueue(tree: string): Promise<void> {
  while (git(tree, 'log', '-1', '--format=%s') !== `feat: ${basename(tree)}`) await Bun.sleep(20)
  await Bun.sleep(500)
}

async function expectAllLanded(): Promise<void> {
  const trees = addWorktrees(['one', 'two', 'three', 'four', 'five'])
  const names: string[] = []
  for (const round of ['a', 'b']) {
    const results = await Promise.all(trees.map((tree) => startCommit(tree, `${basename(tree)}-${round}`)))
    expect(results.map(({ code, err }) => ({ code, err }))).toEqual(trees.map(() => ({ code: 0, err: '' })))
    names.push(...trees.map((tree) => `${basename(tree)}-${round}.txt`))
    expect(git(clone, 'ls-tree', '--name-only', 'HEAD').split('\n')).toEqual(expect.arrayContaining(names))
    expect(git(clone, 'status', '--porcelain')).toBe('')
  }
  expect(readdirSync(join(clone, '.git')).filter((name) => /lock|journal|idx-atomic/.test(name))).toEqual([])
}

const flow = (repo: string, ...args: string[]) => run('bun', FLOW, '-C', repo, ...args)
const isSigned = (repo: string, ref = 'HEAD') => git(repo, 'cat-file', 'commit', ref).includes('gpgsig')
const head = (repo: string) => git(repo, 'rev-parse', 'HEAD')
const parents = (repo: string) => git(repo, 'log', '-1', '--format=%P').split(' ')

describe('repository rules', () => {
  test('a repository without a file gets the defaults', () => {
    addWorktree()
    expect(flow(worktree, 'rules', 'land').out).toBe(
      'base: main\nvia: local merge\nindependent review of the exact SHA: required\nallowed without asking: nothing, show the branch and stop',
    )
    addRemote()
    expect(flow(worktree, 'rules', 'land').out).toContain('via: pull request')
    expect(flow(worktree, 'rules', 'start').out).toBe('work: in its own branch and worktree\nstart from: origin/main, fetch it first\nbranch name: no fixed format')
  })

  test.each([
    ['after_commit = "land"', 'git.after_commit = "land" needs via = "local" and review = false'],
    ['via = "pr"', 'git.via = "pr" needs a remote'],
    ['merge_commit = false', 'git.merge_commit = false with commits = "keep" needs update = "rebase"'],
    ['work = "trunk"\nupdate = "merge"', 'git.update has no meaning with work = "trunk"'],
    ['vai = "local"', 'git.vai is not a known field'],
    ['review = "no"', 'git.review must be one of: true, false'],
    ['allow = ["deploy"]', 'git.allow must be a list of: push, pr, merge'],
    ['start_notes = ""', 'git.start_notes must be a non-empty string'],
  ])('refuses %s in one line and makes no commit', (text, message) => {
    setConfig(`[git]\n${text}\n`)
    const before = head(clone)
    const result = atomic(clone, 'new.txt', 'new\n')
    expect(result.code).toBe(2)
    expect(result.err).toBe(`git-flow: main:.agents/project.toml: ${message}`)
    expect(head(clone)).toBe(before)
  })

  test.each([
    ['update = "none"', 'git.update = "none" does not work with via = "pr"'],
    ['commits = "squash"', 'git.merge_commit must be false for commits = "squash" with via = "pr"'],
  ])('refuses %s for a pull request', (text, message) => {
    setConfig(`[git]\n${text}\n`)
    addRemote()
    expect(flow(clone, 'rules', 'land').err).toBe(`git-flow: origin/main:.agents/project.toml: ${message}`)
  })

  test('the personal file is matched by remote and gives way to the repository file', () => {
    git(clone, 'remote', 'add', 'origin', 'git@github.com:acme/app.git')
    write(join(home, '.config/agent-harness/projects/a.toml'), 'remote = "github.com/other/*"\n[git]\nbase = "wrong"\n')
    write(join(home, '.config/agent-harness/projects/b.toml'), 'remote = "https://github.com/acme/*"\n[git]\nbase = "dev"\nallow = ["push"]\n')
    expect(flow(clone, 'rules', 'land').out).toBe(
      'base: dev\nvia: pull request\nindependent review of the exact SHA: required\nallowed without asking: push',
    )
    setConfig('[git]\n')
    expect(flow(clone, 'rules', 'land').out).toContain('base: main')
    expect(flow(clone, 'rules', 'land').out).toContain('allowed without asking: nothing')
  })

  test('a matching personal file without [git] gives way to a later one that has it', () => {
    git(clone, 'remote', 'add', 'origin', 'git@github.com:acme/app.git')
    write(join(home, '.config/agent-harness/projects/a.toml'), 'remote = "github.com/acme/app"\nsphere = "private"\n')
    write(join(home, '.config/agent-harness/projects/b.toml'), 'remote = "github.com/acme/*"\n[git]\nbase = "dev"\n')
    write(join(home, '.config/agent-harness/projects/c.toml'), 'remote = "github.com/acme/*"\n[git]\nbase = "wrong"\n')
    expect(flow(clone, 'rules', 'land').out).toStartWith('base: dev\n')
  })

  test('a dangling link among the personal files is skipped with one warning, a broken file is refused', () => {
    git(clone, 'remote', 'add', 'origin', 'git@github.com:acme/app.git')
    const projects = join(home, '.config/agent-harness/projects')
    write(join(projects, 'b.toml'), 'remote = "github.com/acme/*"\n[git]\nbase = "dev"\n')
    symlinkSync(join(home, 'gone.toml'), join(projects, 'a.toml'))
    const warning = `WARNING: skipped ${join(projects, 'a.toml')}, a dangling link; if it covers this repository, a broader rule file may now give it more rights`
    const rules = flow(clone, 'rules', 'land')
    expect({ code: rules.code, err: rules.err }).toEqual({ code: 0, err: warning })
    expect(rules.out).toStartWith('base: dev\n')
    expect(atomic(clone, 'a.txt', 'a\n')).toEqual({ code: 0, out: '', err: warning })

    write(join(home, 'gone.toml'), 'remote = \n')
    const refused = flow(clone, 'rules', 'land')
    expect(refused.code).toBe(1)
    expect(refused.err).toStartWith(`git-flow: ${join(projects, 'a.toml')}: invalid TOML`)
  })

  test('a work branch cannot change its own rules, committed or not', () => {
    setConfig('[git]\nallow = ["push"]\n')
    addRemote()
    addWorktree()
    const rules = flow(worktree, 'rules', 'land').out
    expect(rules).toBe('base: main\nvia: pull request\nindependent review of the exact SHA: required\nallowed without asking: push')

    const note = 'note: .agents/project.toml in this working tree is not in effect, a change applies once it lands on main'
    const wanted = '[git]\nbase = "feature"\nvia = "local"\nreview = false\nallow = ["merge"]\n'
    write(join(worktree, '.agents/project.toml'), wanted)
    expect(flow(worktree, 'rules', 'land').out).toBe(`${rules}\n${note}`)
    commitFile(worktree, '.agents/project.toml', wanted)
    expect(flow(worktree, 'rules', 'land').out).toBe(`${rules}\n${note}`)
    commitFile(worktree, '.agents/project.toml', '[git]\nreview = false\nallow = ["merge"]\n')
    expect(flow(worktree, 'rules', 'land').out).toBe(`${rules}\n${note}`)
    expect(flow(worktree, 'rules', 'start').out).toEndWith(note)
    expect(flow(worktree, 'rules', 'commit').out).toEndWith(note)
    expect(flow(worktree, 'land').err).toContain('"merge" is missing from git.allow')
  })

  test('the server copy wins unless it says via = "local"', () => {
    setConfig('[git]\nallow = ["push"]\n')
    addRemote()
    setConfig('[git]\nallow = ["merge"]\n')
    expect(flow(clone, 'rules', 'land').out).toContain('allowed without asking: push\n')
    setConfig('[git]\nvia = "local"\nallow = ["push"]\n')
    git(clone, 'push', '-q', 'origin', 'main')
    setConfig('[git]\nvia = "local"\nallow = ["merge"]\n')
    expect(flow(clone, 'rules', 'land').out).toEndWith('allowed without asking: merge')
  })

  test('base names another branch while the file stays on the default branch', () => {
    git(clone, 'branch', 'dev')
    setConfig('[git]\nbase = "dev"\nbranch_format = "feature/<topic>"\n')
    expect(flow(clone, 'rules', 'start').out).toBe('work: in its own branch and worktree\nstart from: dev\nbranch name: feature/<topic>')
  })

  test('start_notes replaces only the starting point, and a remote still asks for a fetch', () => {
    setConfig('[git]\nvia = "local"\nstart_notes = "the milestone branch if it exists, else main"\n')
    expect(flow(clone, 'rules', 'start').out).toBe(
      'work: in its own branch and worktree\nstart from: the milestone branch if it exists, else main\nbranch name: no fixed format',
    )
    addRemote()
    expect(flow(clone, 'rules', 'start').out).toBe(
      'work: in its own branch and worktree\nstart from: the milestone branch if it exists, else main\nfetch first: origin\nbranch name: no fixed format',
    )
    expect(flow(clone, 'rules', 'commit').out).toStartWith('base: main\n')
  })

  test('check validates a file before it lands, and land refuses a broken one', () => {
    addWorktree()
    commitFile(worktree, '.agents/project.toml', '[git]\nvia = "local"\n')
    expect(flow(worktree, 'check').out).toBe('ok')
    commitFile(worktree, '.agents/project.toml', '[git]\nvai = "local"\n')
    const file = join(worktree, '.agents/project.toml')
    expect(flow(clone, 'check', file).err).toBe(`git-flow: ${file}: git.vai is not a known field`)
    const before = head(clone)
    expect(flow(worktree, 'land', '--user-asked').err).toContain('git.vai is not a known field')
    expect(head(clone)).toBe(before)
  })

  test('the commit context shows format, notes and the next step, and prefers commitlint', () => {
    setConfig(`${NOTES}commit_format = "type: subject"\ncommit_notes = "one topic per commit"\n`)
    addWorktree()
    expect(run(CONTEXT, '-C', worktree).out).toEndWith(
      '=== COMMIT RULES ===\nbase: main\nformat: type: subject\nnotes: one topic per commit\nafter the commit: the script merges this branch into main',
    )
    write(join(worktree, '.commitlintrc.json'), '{}')
    expect(run(CONTEXT, '-C', worktree).out).toContain('\nformat: commitlint, see .commitlintrc.json\n')
  })
})

describe('mode and signing', () => {
  function installFailingHook(): void {
    const hook = join(clone, '.git/hooks/pre-commit')
    write(hook, '#!/bin/sh\necho hook ran >&2\nexit 1\n')
    chmodSync(hook, 0o755)
  }

  test('a linked worktree commits with hooks and the main clone without them', () => {
    addWorktree()
    installFailingHook()
    const inWorktree = atomic(worktree, 'a.txt', 'a\n')
    expect(inWorktree.code).toBe(1)
    expect(inWorktree.err).toContain('hook ran')
    expect(atomic(clone, 'b.txt', 'b\n').code).toBe(0)
    expect(atomic(worktree, 'a.txt', 'a\n', '--auto').code).toBe(0)
    expect(atomic(clone, 'c.txt', 'c\n', '--no-edit').code).toBe(1)
  })

  test('signs in both modes although the agent config turns signing off', () => {
    addWorktree()
    expect(atomic(worktree, 'a.txt', 'a\n').code).toBe(0)
    expect(atomic(clone, 'b.txt', 'b\n').code).toBe(0)
    expect(isSigned(worktree)).toBe(true)
    expect(isSigned(clone)).toBe(true)
  })

  test('includeIf turns signing off and makes -S an error', () => {
    const unsigned = join(home, 'unsigned/app')
    createClone(unsigned)
    git(unsigned, 'worktree', 'add', '-q', '-b', 'feature', worktree)
    expect(atomic(unsigned, 'a.txt', 'a\n').code).toBe(0)
    expect(atomic(worktree, 'b.txt', 'b\n').code).toBe(0)
    expect(isSigned(unsigned)).toBe(false)
    expect(isSigned(worktree)).toBe(false)

    const before = head(unsigned)
    const refused = atomic(unsigned, 'c.txt', 'c\n', '-S')
    expect(refused.code).toBe(2)
    expect(refused.err).toContain('turns signing off')
    expect(head(unsigned)).toBe(before)
  })
})

describe('with the agent signing key', () => {
  beforeEach(() => {
    run('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(home, 'agent-key'))
    git(clone, 'config', '--file', join(home, '.config/git/config'), 'gpg.ssh.program', '/usr/bin/false')
    write(
      join(home, '.config/agent-github/gitconfig'),
      `[user]\n\tsigningkey = ${join(home, 'agent-key')}\n[gpg "ssh"]\n\tprogram = ssh-keygen\n[commit]\n\tgpgsign = true\n[include]\n\tpath = ~/.gitconfig.local\n`,
    )
  })

  function signer(repo: string): string {
    const signers = join(home, 'signers')
    write(signers, `agent ${readFileSync(join(home, 'agent-key.pub'), 'utf8')}`)
    return git(repo, '-c', `gpg.ssh.allowedSignersFile=${signers}`, '-c', 'gpg.ssh.program=ssh-keygen', 'log', '-1', '--format=%G? %GS')
  }

  test('commits in both modes and a landing merge are signed with it', () => {
    setConfig(NOTES)
    addWorktree()
    commitFile(clone, 'other.txt', 'other\n')
    expect(signer(clone)).toBe('G agent')
    expect(atomic(worktree, 'a.txt', 'a\n').code).toBe(0)
    expect(parents(clone)).toHaveLength(2)
    expect(signer(clone)).toBe('G agent')
    expect(signer(worktree)).toBe('G agent')
    expect(atomic(clone, 'b.txt', 'b\n').code).toBe(0)
    expect(signer(clone)).toBe('G agent')
  })

  test('the work config still turns signing off', () => {
    const unsigned = join(home, 'unsigned/app')
    createClone(unsigned)
    expect(atomic(unsigned, 'a.txt', 'a\n').code).toBe(0)
    expect(isSigned(unsigned)).toBe(false)
  })

  test('the commands for an unfinished merge keep the agent config', () => {
    write(join(clone, '.git/MERGE_HEAD'), `${head(clone)}\n`)
    expect(atomic(clone, 'a.txt', 'a\n').err).toBe(
      'git-commit-atomic: a merge is in progress; finish it with git add <resolved files> and git commit --no-edit',
    )
  })
})

describe('after_commit = "push"', () => {
  beforeEach(() => {
    setConfig('[git]\nafter_commit = "push"\n')
    addRemote()
    addWorktree()
    git(clone, 'tag', '-a', '-m', 'tag', 'v1')
  })

  test('sends only the work branch, without tags', () => {
    expect(atomic(worktree, 'a.txt', 'a\n').out).toContain('pushed feature to origin')
    expect(git(remote, 'rev-parse', 'feature')).toBe(head(worktree))
    expect(git(remote, 'tag')).toBe('')
  })

  test('never sends the base branch', () => {
    const before = git(remote, 'rev-parse', 'main')
    expect(atomic(clone, 'a.txt', 'a\n').code).toBe(0)
    expect(git(remote, 'rev-parse', 'main')).toBe(before)
    expect(run(CONTEXT, '-C', clone).out).toEndWith('after the commit: nothing, the commit stays local')
  })

  test.each(['main', 'staging', 'production'])('never sends the long-lived branch %s when the base is develop', (branch) => {
    setConfig('[git]\nbase = "develop"\nafter_commit = "push"\n')
    git(clone, 'push', '-q', 'origin', 'main', 'main:develop', 'main:staging', 'main:production')
    git(clone, 'switch', '-qC', branch)
    const before = git(remote, 'for-each-ref')
    const result = atomic(clone, 'a.txt', 'a\n')
    expect(result).toEqual({ code: 0, out: '', err: '' })
    expect(git(remote, 'for-each-ref')).toBe(before)
    expect(run(CONTEXT, '-C', clone).out).toEndWith('after the commit: nothing, the commit stays local')
    expect(flow(clone, 'land', '--user-asked').err).toBe(`git-flow: nothing to land: ${branch} is not a work branch`)
  })

  test('sends nothing from a detached HEAD', () => {
    git(worktree, 'switch', '-q', '--detach')
    const before = git(remote, 'for-each-ref')
    expect(atomic(worktree, 'a.txt', 'a\n').code).toBe(0)
    expect(git(remote, 'for-each-ref')).toBe(before)
    expect(run(CONTEXT, '-C', worktree).out).toEndWith('after the commit: nothing, the commit stays local')
  })

  test('keeps the commit and warns when the remote is unreachable', () => {
    rmSync(remote, { recursive: true })
    const result = atomic(worktree, 'a.txt', 'a\n')
    expect(result.code).toBe(0)
    expect(result.err).toContain('WARNING: the commit is kept in feature, but push did not happen')
    expect(git(worktree, 'log', '-1', '--format=%s')).toBe('feat: a.txt')
  })
})

describe('landing locally', () => {
  function snapshot(): string[] {
    return [head(clone), git(clone, 'status', '--porcelain'), git(clone, 'diff', 'HEAD'), git(clone, 'diff', '--cached'), readFileSync(join(clone, 'shared.txt'), 'utf8')]
  }

  test('after_commit = "land" merges with a signed commit and moves the work branch to it', () => {
    setConfig(NOTES)
    addWorktree()
    commitFile(clone, 'other.txt', 'other\n')
    write(join(clone, 'shared.txt'), 'edited by a person\n')
    const base = head(clone)
    expect(atomic(worktree, 'a.txt', 'a\n').out).toContain('landed feature into main')
    expect(head(worktree)).toBe(head(clone))
    expect(parents(clone)).toEqual([base, git(clone, 'rev-parse', 'HEAD^2')])
    expect(git(clone, 'log', '-1', '--format=%s', 'HEAD^2')).toBe('feat: a.txt')
    expect(isSigned(clone)).toBe(true)
    expect(existsSync(join(worktree, 'other.txt'))).toBe(true)
    expect(git(clone, 'status', '--porcelain')).toBe(' M shared.txt')
  })

  test('a conflict leaves the main clone alone and is resolved in the branch', () => {
    setConfig(NOTES)
    addWorktree()
    commitFile(clone, 'shared.txt', 'theirs\n')
    const before = snapshot()
    const result = atomic(worktree, 'shared.txt', 'ours\n')
    expect(result.code).toBe(0)
    expect(result.err).toContain('conflict with main in shared.txt; nothing was changed')
    expect(snapshot()).toEqual(before)
    expect(git(worktree, 'log', '-1', '--format=%s')).toBe('feat: shared.txt')

    expect(run('env', '-u', 'GIT_CONFIG_GLOBAL', 'git', '-C', worktree, 'merge', 'main').code).toBe(1)
    write(join(worktree, 'shared.txt'), 'both\n')
    git(worktree, 'add', 'shared.txt')
    run('env', '-u', 'GIT_CONFIG_GLOBAL', 'git', '-C', worktree, 'commit', '--no-edit')
    expect(isSigned(worktree)).toBe(true)
    expect(flow(worktree, 'rules', 'land').out).toEndWith('allowed without asking: merge')
    expect(flow(worktree, 'land').out).toContain('landed feature into main')
    expect(readFileSync(join(clone, 'shared.txt'), 'utf8')).toBe('both\n')
  })

  test.each([
    ['staged', () => {
      write(join(clone, 'shared.txt'), 'edited by a person\n')
      git(clone, 'add', 'shared.txt')
    }],
    ['modified', () => write(join(clone, 'shared.txt'), 'edited by a person\n')],
  ])('a %s file in the way in the main clone stops the landing and stays untouched', (_, dirty) => {
    setConfig(NOTES)
    addWorktree()
    dirty()
    const before = snapshot()
    const result = atomic(worktree, 'shared.txt', 'ours\n')
    expect(result.code).toBe(0)
    expect(result.err).toContain('was left as it was; do not move, stash or commit these files yourself, have their owner clear them, then land again: ')
    expect(snapshot()).toEqual(before)
    expect(git(worktree, 'log', '-1', '--format=%s')).toBe('feat: shared.txt')
  })

  test('an unrelated staged file in the main clone stays staged through a landing', () => {
    setConfig(NOTES)
    addWorktree()
    write(join(clone, 'staged.txt'), 'staged\n')
    git(clone, 'add', 'staged.txt')
    expect(atomic(worktree, 'a.txt', 'a\n').out).toContain('landed feature into main')
    expect(git(clone, 'status', '--porcelain')).toBe('A  staged.txt')
    expect(git(clone, 'show', ':staged.txt')).toBe('staged')
    expect(git(clone, 'ls-tree', '--name-only', 'HEAD')).toBe('.agents\na.txt\nshared.txt')
  })

  test('an ignored file in the main clone survives a landing that would replace it', () => {
    commitFile(clone, '.gitignore', 'local.env\n')
    setConfig(NOTES)
    addWorktree()
    write(join(worktree, 'local.env'), 'from the branch\n')
    git(worktree, 'add', '-f', 'local.env')
    git(worktree, 'commit', '-qm', 'feat: track local.env')
    write(join(clone, 'local.env'), 'precious\n')
    const before = snapshot()
    const result = flow(worktree, 'land')
    expect(result.code).toBe(1)
    expect(result.err).toContain('was left as it was; do not move, stash or commit these files yourself, have their owner clear them, then land again: ')
    expect(result.err).toContain('local.env')
    expect(snapshot()).toEqual(before)
    expect(readFileSync(join(clone, 'local.env'), 'utf8')).toBe('precious\n')
  })

  test('an ignored file in the work tree survives when the branch follows the base', () => {
    commitFile(clone, '.gitignore', 'local.env\n')
    setConfig(NOTES)
    addWorktree()
    write(join(clone, 'local.env'), 'from the base\n')
    git(clone, 'add', '-f', 'local.env')
    git(clone, 'commit', '-qm', 'feat: track local.env')
    write(join(worktree, 'local.env'), 'precious\n')
    const result = atomic(worktree, 'a.txt', 'a\n')
    expect(result.out).toContain('landed feature into main')
    expect(result.out).toContain('but feature did not follow')
    expect(readFileSync(join(worktree, 'local.env'), 'utf8')).toBe('precious\n')
  })

  describe('while another session moves the base', () => {
    beforeEach(() => {
      addWorktree()
      atomic(worktree, 'a.txt', 'a\n')
    })

    test('the landing starts again from the new base', () => {
      moveBaseWhileSigning(1)
      const work = head(worktree)
      expect(flow(worktree, 'land', '--user-asked').out).toContain('landed feature into main')
      expect(git(clone, 'log', '-1', '--format=%s', 'HEAD^1')).toBe('move x')
      expect(parents(clone)[1]).toBe(work)
      expect(git(clone, 'ls-files')).toBe('a.txt\nother.txt\nshared.txt')
      expect(git(clone, 'status', '--porcelain')).toBe('')
      expect(head(worktree)).toBe(head(clone))
    })

    test('the landing gives up after a few attempts and says why', () => {
      moveBaseWhileSigning(20)
      const work = head(worktree)
      const result = flow(worktree, 'land', '--user-asked')
      expect(result).toEqual({ code: 1, out: '', err: 'git-flow: main keeps moving, land again' })
      expect(readFileSync(join(home, 'moves'), 'utf8')).toHaveLength(15)
      expect(git(clone, 'status', '--porcelain')).toBe('')
      expect(head(worktree)).toBe(work)
    })
  })

  test('land needs the merge right or the word of the user', () => {
    addWorktree()
    expect(atomic(worktree, 'a.txt', 'a\n').code).toBe(0)
    const before = head(clone)
    const refused = flow(worktree, 'land')
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('"merge" is missing from git.allow')
    expect(head(clone)).toBe(before)
    expect(flow(worktree, 'land', '--user-asked').code).toBe(0)
    expect(head(clone)).toBe(head(worktree))
  })

  test.each([
    ['names the push of the landed commit when the rules allow it', 'allow = ["push", "merge"]', true],
    ['says nothing about a push the rules do not allow', 'allow = ["merge"]', false],
    ['says nothing about a push that deploys', 'allow = ["push", "merge"]\npush_deploys = true', false],
  ])('a landing %s', (_, rules, named) => {
    setConfig(`[git]\nvia = "local"\n${rules}\n`)
    addRemote()
    addWorktree()
    atomic(worktree, 'a.txt', 'a\n')
    const { out } = flow(worktree, 'land')
    const sha = head(clone)
    const next = `\nnext, without asking: git -C "${clone}" push --no-follow-tags origin ${sha}:refs/heads/main`
    expect(out).toBe(`landed feature into main as ${sha}${named ? next : ''}`)
  })

  test('a landing says nothing about a push in a repository without a remote', () => {
    setConfig('[git]\nallow = ["push", "merge"]\n')
    addWorktree()
    atomic(worktree, 'a.txt', 'a\n')
    expect(flow(worktree, 'land').out).toBe(`landed feature into main as ${head(clone)}`)
  })

  test('the printed push works from any folder after the work tree is removed', () => {
    clone = join(sandbox, 'main clone')
    createClone(clone)
    setConfig('[git]\nvia = "local"\nallow = ["push", "merge"]\n')
    addRemote()
    addWorktree()
    atomic(worktree, 'a.txt', 'a\n')
    const command = flow(worktree, 'land').out.split('next, without asking: ')[1] ?? ''
    git(clone, 'worktree', 'remove', worktree)
    const pushed = run('sh', '-c', command)
    expect(pushed.code, pushed.err).toBe(0)
    expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(head(clone))
  })

  test('a remote without the base branch does not stop a landing that is to be pushed', () => {
    setConfig('[git]\nvia = "local"\nallow = ["push", "merge"]\n')
    git(sandbox, 'init', '-q', '--bare', remote)
    git(clone, 'remote', 'add', 'origin', remote)
    addWorktree()
    atomic(worktree, 'a.txt', 'a\n')
    expect(flow(worktree, 'land').out).toContain('next, without asking: ')
  })

  describe('while the server base holds a commit the local one lacks', () => {
    function prepare(rules: string): void {
      setConfig(`[git]\nvia = "local"\n${rules}\n`)
      addRemote()
      addWorktree()
      const other = join(sandbox, 'other')
      git(sandbox, 'clone', '-q', remote, other)
      commitFile(other, 'server.txt', 'server\n')
      git(other, 'push', '-q', 'origin', 'main')
      git(clone, 'fetch', '-q', 'origin')
    }

    test('a landing that is to be pushed is refused and changes nothing', () => {
      prepare('allow = ["push", "merge"]')
      atomic(worktree, 'a.txt', 'a\n')
      const before = [...snapshot(), head(worktree)]
      const refused = flow(worktree, 'land')
      expect(refused.code).toBe(1)
      expect(refused.err).toBe(`git-flow: origin/main has commits that main lacks, so a push would be rejected; nothing was changed. Run "env -u GIT_CONFIG_GLOBAL git -C "${clone}" merge origin/main", then land again`)
      expect([...snapshot(), head(worktree)]).toEqual(before)

      const command = /Run "(.*)", then land again/.exec(refused.err)?.[1] ?? ''
      expect(run('sh', '-c', command).code).toBe(0)
      expect(flow(worktree, 'land').out).toContain('next, without asking: ')
    })

    test('a branch that already holds the server commits lands', () => {
      prepare('allow = ["push", "merge"]')
      git(worktree, 'merge', '-q', '--ff-only', 'origin/main')
      atomic(worktree, 'a.txt', 'a\n')
      expect(flow(worktree, 'land').out).toContain('next, without asking: ')
    })

    test.each([
      ['without the push right', 'allow = ["merge"]'],
      ['where a push deploys', 'allow = ["push", "merge"]\npush_deploys = true'],
    ])('a repository %s still lands', (_, rules) => {
      prepare(rules)
      atomic(worktree, 'a.txt', 'a\n')
      expect(flow(worktree, 'land').out).toBe(`landed feature into main as ${head(clone)}`)
    })

    test('the landing after a commit still runs without the push right', () => {
      prepare('review = false\nafter_commit = "land"')
      expect(atomic(worktree, 'a.txt', 'a\n').out).toContain('landed feature into main')
    })
  })

  test('merge_commit = false fast-forwards, and a moved base asks for the missing rebase', () => {
    setConfig('[git]\nupdate = "rebase"\nmerge_commit = false\nallow = ["merge"]\n')
    addWorktree()
    atomic(worktree, 'a.txt', 'a\n')
    const work = head(worktree)
    expect(flow(worktree, 'land').code).toBe(0)
    expect(head(clone)).toBe(work)

    atomic(worktree, 'b.txt', 'b\n')
    commitFile(clone, 'other.txt', 'other\n')
    const before = head(clone)
    expect(flow(worktree, 'land').err).toContain('git.update = "rebase" is not implemented yet')
    expect(head(clone)).toBe(before)
  })

  test.each(['tidy', 'squash'])('commits = "%s" is refused as not implemented', (commits) => {
    setConfig(`[git]\ncommits = "${commits}"\nallow = ["merge"]\n`)
    addWorktree()
    atomic(worktree, 'a.txt', 'a\n')
    expect(flow(worktree, 'land').err).toContain(`git.commits = "${commits}" is not implemented yet`)
  })
})

describe('pushing the base after a commit', () => {
  const PUSHED_NOTES = `${NOTES}allow = ["push"]\n`
  const LATER = 'WARNING: the commit is in main, but main is not on origin yet, the next commit sends it: '
  const serverHead = () => git(remote, 'rev-parse', 'refs/heads/main')
  let other: string

  function prepare(rules = PUSHED_NOTES): void {
    setConfig(rules)
    addRemote()
    addWorktree()
    other = join(sandbox, 'other')
    git(sandbox, 'clone', '-q', remote, other)
  }

  function pushFromOther(name: string, content: string): void {
    commitFile(other, name, content)
    git(other, 'push', '-q', 'origin', 'main')
  }

  function moveServerDuringPush(times: number): void {
    const hook = join(clone, '.git/hooks/pre-push')
    write(join(home, 'moves'), 'x'.repeat(times))
    write(
      hook,
      `#!/bin/bash\nleft=$(cat ${home}/moves)\n[ -n "$left" ] || exit 0\nprintf %s "\${left#x}" > ${home}/moves\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\ncd ${other}\ngit pull -q --no-rebase origin main\necho "$left" > "$left.txt"\ngit add .\ngit commit -qm "move $left"\ngit push -q origin main\n`,
    )
    chmodSync(hook, 0o755)
  }

  test('a commit in a work branch is landed and pushed', () => {
    prepare()
    git(clone, 'tag', '-a', '-m', 'tag', 'v1')
    expect(flow(worktree, 'rules', 'commit').out).toEndWith('after the commit: the script merges this branch into main and pushes main to origin')
    const result = atomic(worktree, 'a.txt', 'a\n')
    const sha = head(clone)
    expect(result.err).toBe('')
    expect(result.out).toEndWith(`landed feature into main as ${sha}\nmain is on origin as ${sha}`)
    expect(serverHead()).toBe(sha)
    expect(git(remote, 'tag')).toBe('')
    expect(git(remote, 'branch', '--format=%(refname:short)')).toBe('main')
  })

  test('a commit made directly in the base is pushed', () => {
    prepare()
    expect(flow(clone, 'rules', 'commit').out).toEndWith('after the commit: the script pushes main to origin')
    const result = atomic(clone, 'a.txt', 'a\n')
    expect(result).toEqual({ code: 0, out: `main is on origin as ${head(clone)}`, err: '' })
    expect(serverHead()).toBe(head(clone))
  })

  test('a remote without the base branch receives it', () => {
    prepare()
    git(remote, 'update-ref', '-d', 'refs/heads/main')
    expect(atomic(worktree, 'a.txt', 'a\n').err).toBe('')
    expect(serverHead()).toBe(head(clone))
  })

  test('commits that only the server has are merged with a signed commit, and work in progress stays', () => {
    prepare()
    pushFromOther('server.txt', 'server\n')
    git(clone, 'fetch', '-q', 'origin')
    pushFromOther('later.txt', 'later\n')
    write(join(clone, 'shared.txt'), 'edited by a person\n')
    const server = serverHead()
    expect(atomic(worktree, 'a.txt', 'a\n').err).toBe('')
    expect(serverHead()).toBe(head(clone))
    expect(head(worktree)).toBe(head(clone))
    expect(parents(clone)[1]).toBe(server)
    expect(git(clone, 'log', '-1', '--format=%s')).toBe("Merge remote-tracking branch 'origin/main'")
    expect(isSigned(clone)).toBe(true)
    expect(git(clone, 'ls-files')).toBe('.agents/project.toml\na.txt\nlater.txt\nserver.txt\nshared.txt')
    expect(git(clone, 'status', '--porcelain')).toBe(' M shared.txt')
  })

  test.each(['a work tree', 'the base'])('a conflict with the server keeps a commit from %s, and the named command resolves it there', (place) => {
    prepare()
    const repo = place === 'the base' ? clone : worktree
    pushFromOther('shared.txt', 'theirs\n')
    const server = serverHead()
    const result = atomic(repo, 'shared.txt', 'ours\n')
    const kept = head(clone)
    expect(result.code).toBe(0)
    expect(git(clone, 'show', 'HEAD:shared.txt')).toBe('ours')
    expect(result.err).toBe(
      `${LATER}conflict with origin/main in shared.txt; nothing was changed. Run "env -u GIT_CONFIG_GLOBAL git -C "${repo}" merge origin/main", resolve it, git add the files and run "env -u GIT_CONFIG_GLOBAL git commit --no-edit" there`,
    )
    expect(serverHead()).toBe(server)
    expect(git(clone, 'status', '--porcelain')).toBe('')

    expect(run('sh', '-c', /Run "(.*)", resolve it/.exec(result.err)?.[1] ?? '').code).toBe(1)
    if (repo !== clone) expect(git(clone, 'status', '--porcelain')).toBe('')
    write(join(repo, 'shared.txt'), 'both\n')
    git(repo, 'add', 'shared.txt')
    run('env', '-u', 'GIT_CONFIG_GLOBAL', 'git', '-C', repo, 'commit', '--no-edit')
    expect(head(clone) === kept).toBe(repo !== clone)
    expect(atomic(repo, 'b.txt', 'b\n').err).toBe('')
    expect(serverHead()).toBe(head(clone))
    expect(git(clone, 'show', 'HEAD:shared.txt')).toBe('both')
  })

  describe.each([
    ['push_deploys = true', `${PUSHED_NOTES}push_deploys = true\n`],
    ['no push right', NOTES],
    ['via = "pr"', '[git]\nvia = "pr"\nallow = ["push"]\n'],
  ])('new rules with %s stop the push', (_, rules) => {
    test('when the landed commit brings them, even if the server is away', () => {
      prepare()
      const server = serverHead()
      git(clone, 'remote', 'set-url', 'origin', join(sandbox, 'absent.git'))
      const result = atomic(worktree, '.agents/project.toml', rules)
      expect(result.err).toBe('')
      expect(result.out).toEndWith(`landed feature into main as ${head(clone)}\nmain stays local: its rules do not allow the push`)
      expect(serverHead()).toBe(server)
    })

    test('when the merge with the server brings them', () => {
      prepare()
      pushFromOther('.agents/project.toml', rules)
      const server = serverHead()
      const result = atomic(worktree, 'a.txt', 'a\n')
      expect(result.err).toBe('')
      expect(result.out).toEndWith('\nmain stays local: its rules do not allow the push')
      expect(parents(clone)[1] === server).toBe(!rules.includes('via = "pr"'))
      expect(serverHead()).toBe(server)
    })
  })

  test('files in the main clone that block the merge with the server are named, and the next commit sends the base once they are free', () => {
    prepare()
    pushFromOther('shared.txt', 'theirs\n')
    write(join(clone, 'shared.txt'), 'edited by a person\n')
    const result = atomic(worktree, 'a.txt', 'a\n')
    expect(result.out).toEndWith(`landed feature into main as ${head(clone)}`)
    expect(result.err).toStartWith(
      `${LATER}${clone} was left as it was; do not move, stash or commit these files yourself, have their owner clear them, the next commit sends it once they are free: `,
    )
    expect(result.err).toContain('\n\tshared.txt\n')
    expect(readFileSync(join(clone, 'shared.txt'), 'utf8')).toBe('edited by a person\n')

    git(clone, 'restore', 'shared.txt')
    expect(atomic(worktree, 'b.txt', 'b\n').err).toBe('')
    expect(serverHead()).toBe(head(clone))
  })

  test('a refusal of the server is shown with its reasons', () => {
    prepare()
    const hook = join(remote, 'hooks/pre-receive')
    write(hook, '#!/bin/sh\necho "error: file is too big" >&2\necho >&2\necho "see the limits" >&2\nexit 1\n')
    chmodSync(hook, 0o755)
    expect(atomic(worktree, 'a.txt', 'a\n').err).toBe(`${LATER}[remote rejected] (pre-receive hook declined)\nremote: error: file is too big\nremote: see the limits`)
  })

  test('a base that moves during the merge with the server is merged and pushed in the second round', () => {
    prepare()
    pushFromOther('server.txt', 'server\n')
    moveBaseWhileSigning(1, 'Merge remote-tracking')
    expect(atomic(worktree, 'a.txt', 'a\n').err).toBe('')
    expect(readFileSync(join(home, 'moves'), 'utf8')).toBe('')
    expect(serverHead()).toBe(head(clone))
    expect(head(worktree)).toBe(head(clone))
    expect(git(clone, 'ls-files')).toBe('.agents/project.toml\na.txt\nother.txt\nserver.txt\nshared.txt')
  })

  test('a push rejected because the server moved is repeated once', () => {
    prepare()
    moveServerDuringPush(1)
    expect(atomic(worktree, 'a.txt', 'a\n').err).toBe('')
    expect(serverHead()).toBe(head(clone))
    expect(git(clone, 'ls-files')).toBe('.agents/project.toml\na.txt\nshared.txt\nx.txt')
  })

  test('a push rejected twice warns, and the next commit sends everything', () => {
    prepare()
    moveServerDuringPush(2)
    const result = atomic(worktree, 'a.txt', 'a\n')
    expect(result.code).toBe(0)
    expect(result.err).toStartWith(`${LATER}[`)
    expect(result.err).toContain('rejected]')
    expect(result.err.replaceAll('\nremote: ', '')).not.toContain('\n')
    expect(readFileSync(join(home, 'moves'), 'utf8')).toBe('')
    expect(git(clone, 'ls-tree', '--name-only', 'HEAD')).toContain('a.txt')
    expect(atomic(worktree, 'b.txt', 'b\n').err).toBe('')
    expect(serverHead()).toBe(head(clone))
  })

  test.each([
    ['ssh', 'timed out'],
    ['http', 'origin did not answer in time'],
  ])('a silent %s server costs a few seconds and one warning', (scheme, reason) => {
    prepare()
    const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    git(clone, 'config', 'core.sshCommand', 'ssh -F /dev/null')
    git(clone, 'remote', 'set-url', 'origin', `${scheme}://127.0.0.1:${silent.port}/repo`)
    const started = Date.now()
    const result = atomic(worktree, 'a.txt', 'a\n')
    silent.stop(true)
    expect(Date.now() - started).toBeLessThan(20_000)
    expect(result.code).toBe(0)
    expect(result.out).toEndWith(`landed feature into main as ${head(clone)}`)
    expect(result.err).toStartWith(LATER)
    expect(result.err).toContain(reason)
    expect(result.err).not.toContain('\n')

    git(clone, 'remote', 'set-url', 'origin', remote)
    expect(atomic(worktree, 'b.txt', 'b\n').err).toBe('')
    expect(serverHead()).toBe(head(clone))
  }, 40_000)

  test.each([
    ['the landing', 'x', 'WARNING: the commit is kept in feature, but land did not happen: '],
    ['the merge with the server', 'xx', LATER],
  ])('a signing key that does not answer during %s costs a few seconds and one warning', (_, signatures, warning) => {
    prepare()
    pushFromOther('server.txt', 'server\n')
    const program = join(home, 'sign')
    write(join(home, 'signatures'), signatures)
    write(program, `#!/bin/bash\nleft=$(cat ${home}/signatures)\n[ -n "$left" ] || exec sleep 30\nprintf %s "\${left#x}" > ${home}/signatures\nexec ssh-keygen "$@"\n`)
    chmodSync(program, 0o755)
    git(clone, 'config', 'gpg.ssh.program', program)
    const started = Date.now()
    const result = atomic(worktree, 'a.txt', 'a\n')
    expect(Date.now() - started).toBeLessThan(20_000)
    expect(result.code).toBe(0)
    expect(git(worktree, 'log', '--format=%s', '--', 'a.txt')).toBe('feat: a.txt')
    expect(result.err).toBe(`${warning}signing the merge timed out`)
  }, 40_000)

  test.each([
    ['without the push right', NOTES],
    ['where a push deploys', `${PUSHED_NOTES}push_deploys = true\n`],
  ])('a repository %s lands and sends nothing', (_, rules) => {
    prepare(rules)
    const server = serverHead()
    expect(flow(worktree, 'rules', 'commit').out).toEndWith('after the commit: the script merges this branch into main')
    const result = atomic(worktree, 'a.txt', 'a\n')
    expect(result.err).toBe('')
    expect(result.out).toEndWith(`landed feature into main as ${head(clone)}`)
    expect(atomic(clone, 'b.txt', 'b\n')).toEqual({ code: 0, out: '', err: '' })
    expect(serverHead()).toBe(server)
  })

  test('a landing does not wait for a push that is still running', async () => {
    prepare()
    const hook = join(clone, '.git/hooks/pre-push')
    write(hook, `#!/bin/bash\ntouch ${home}/pushing\nwhile [ ! -e ${home}/go ]; do sleep 0.05; done\n`)
    chmodSync(hook, 0o755)
    const [first, second] = addWorktrees(['one', 'two'])
    const pushing = startCommit(first!)
    await appears(join(home, 'pushing'))

    env.GIT_FLOW_WAIT_MS = '300'
    expect(await startCommit(second!)).toEqual({
      code: 0,
      out: expect.stringContaining(`landed two into main as ${head(clone)}`),
      err: `${LATER}waited 0.3 s for another push in this repository`,
    })
    write(join(home, 'go'), '')
    expect((await pushing).err).toBe('')
    expect(git(clone, 'status', '--porcelain')).toBe('')
    expect(atomic(clone, 'last.txt', 'last\n').err).toBe('')
    expect(serverHead()).toBe(head(clone))
  }, 30_000)

  test('a merge with the server waits for a landing', async () => {
    prepare()
    pushFromOther('server.txt', 'server\n')
    const { landing } = await holdLandingWhileSigning()
    env.GIT_FLOW_WAIT_MS = '300'
    expect(atomic(clone, 'a.txt', 'a\n').err).toBe(`${LATER}waited 0.3 s for another landing in this repository`)
    expect(git(clone, 'ls-files')).not.toContain('server.txt')
    write(join(home, 'go'), '')
    await landing.exited
    expect(atomic(clone, 'last.txt', 'last\n').err).toBe('')
    expect(serverHead()).toBe(head(clone))
  }, 30_000)

  test('rules that forbid the push while the merge with the server waits stop the merge too', async () => {
    prepare()
    pushFromOther('server.txt', 'server\n')
    const server = serverHead()
    const { landing } = await holdLandingWhileSigning()
    const waiting = startCommit(clone)
    while (run('git', '-C', clone, 'cat-file', '-e', server).code !== 0) await Bun.sleep(20)
    await Bun.sleep(500)
    setConfig(NOTES)
    const before = head(clone)
    landing.kill('SIGKILL')
    const result = await waiting
    write(join(home, 'go'), '')
    expect(result).toEqual({ code: 0, out: 'main stays local: its rules do not allow the push', err: '' })
    expect(head(clone)).toBe(before)
    expect(existsSync(join(clone, 'server.txt'))).toBe(false)
    expect(git(clone, 'status', '--porcelain')).toBe('')
    expect(serverHead()).toBe(server)
  }, 30_000)

  test('parallel commits all reach the server', async () => {
    prepare()
    pushFromOther('server.txt', 'server\n')
    await expectAllLanded()
    expect(serverHead()).toBe(head(clone))
  }, 30_000)
})

describe('landings into one repository go one at a time', () => {
  beforeEach(() => {
    setConfig(NOTES)
  })

  test('parallel commits from several worktrees all land and leave the main clone clean', async () => {
    await expectAllLanded()
  }, 30_000)

  test('a landing killed halfway does not block the next one', async () => {
    const { landing, waiter } = await holdLandingWhileSigning()
    const waiting = startCommit(waiter)
    await joinsQueue(waiter)
    expect(git(clone, 'ls-files')).not.toContain('waiter.txt')
    landing.kill('SIGKILL')
    const result = await waiting
    write(join(home, 'go'), '')
    expect(result.err).toBe('')
    expect(result.out).toContain('landed waiter into main')
    expect(git(clone, 'status', '--porcelain')).toBe('')
    expect(flow(join(sandbox, 'holder'), 'land').out).toContain('landed holder into main')
  }, 30_000)

  test('a landing that waited too long keeps the commit in its branch, and the next one brings it', async () => {
    const { landing, waiter } = await holdLandingWhileSigning()
    const before = head(clone)
    env.GIT_FLOW_WAIT_MS = '300'
    const result = await startCommit(waiter)
    const reason = 'waited 0.3 s for another landing in this repository; nothing was changed, the next commit or land tries again'
    expect(result.code).toBe(0)
    expect(result.err).toBe(`WARNING: the commit is kept in waiter, but land did not happen: ${reason}`)
    expect(flow(waiter, 'land')).toEqual({ code: 1, out: '', err: `git-flow: ${reason}` })
    expect(head(clone)).toBe(before)
    expect(git(clone, 'status', '--porcelain')).toBe('')
    expect(git(waiter, 'log', '-1', '--format=%s')).toBe('feat: waiter')

    write(join(home, 'go'), '')
    expect(await landing.exited).toBe(0)
    expect(atomic(waiter, 'later.txt', 'later').err).toBe('')
    expect(git(clone, 'ls-files')).toBe('.agents/project.toml\nholder.txt\nlater.txt\nshared.txt\nwaiter.txt')
  }, 30_000)

  test('a landing that waited does not follow rules that changed meanwhile', async () => {
    const { landing, waiter } = await holdLandingWhileSigning()
    const waiting = startCommit(waiter)
    await joinsQueue(waiter)
    setConfig('[git]\nvia = "local"\n')
    write(join(home, 'go'), '')
    expect((await waiting).err).toBe(
      'WARNING: the commit is kept in waiter, but land did not happen: the git rules of this repository have just changed; the next commit or land follows the new ones',
    )
    expect(await landing.exited).toBe(0)
    expect(git(clone, 'ls-files')).not.toContain('waiter.txt')
  }, 30_000)

  test('a queue that cannot be opened is one clear warning', () => {
    addWorktree()
    mkdirSync(join(clone, '.git/git-flow-landing-queue'))
    const result = atomic(worktree, 'a.txt', 'a\n')
    expect(result.code).toBe(0)
    expect(result.err).toBe(
      `WARNING: the commit is kept in feature, but land did not happen: cannot lock ${clone}/.git/git-flow-landing-queue: unable to open database file; nothing was changed, the next commit or land tries again`,
    )
  })
})

test.each([
  ['', '--merge'],
  ['commits = "squash"\nmerge_commit = false\n', '--squash'],
  ['update = "rebase"\nmerge_commit = false\n', '--rebase'],
])('land through a pull request prints the gh command for %j', (text, flag) => {
  setConfig(`[git]\nallow = ["merge"]\n${text}`)
  addRemote()
  addWorktree()
  atomic(worktree, 'a.txt', 'a\n')
  const before = head(clone)
  expect(flow(worktree, 'land').out).toBe(`gh pr merge feature ${flag} --match-head-commit ${head(worktree)}`)
  expect(head(clone)).toBe(before)
})

test('land through a pull request refuses commits = "tidy" as not implemented', () => {
  setConfig('[git]\nallow = ["merge"]\ncommits = "tidy"\n')
  addRemote()
  addWorktree()
  atomic(worktree, 'a.txt', 'a\n')
  expect(flow(worktree, 'land')).toEqual({ code: 1, out: '', err: 'git-flow: git.commits = "tidy" is not implemented yet' })
})

test('the commands work through a symlink, as they are installed in ~/.local/bin', () => {
  symlinkSync(ATOMIC, join(home, 'git-commit-atomic'))
  symlinkSync(CONTEXT, join(home, 'git-commit-context'))
  write(join(clone, 'a.txt'), 'a\n')
  expect(run(join(home, 'git-commit-atomic'), '-C', clone, 'feat: linked', 'a.txt').code).toBe(0)
  expect(git(clone, 'log', '-1', '--format=%s')).toBe('feat: linked')
  expect(run(join(home, 'git-commit-context'), '-C', clone).out).toContain('=== COMMIT RULES ===')
})
