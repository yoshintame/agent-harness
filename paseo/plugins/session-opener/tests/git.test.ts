import { afterAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { RemoteBranchState } from '../server/directory-recovery'
import { nodeGit, remoteBranchStateOf } from '../server/git'
import { scratchDir } from './fixtures'

const scratch = realpathSync(scratchDir('session-opener-git-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()
}

const repo = join(scratch, 'repo')
mkdirSync(repo)
git(repo, ['init', '-q', '-b', 'main'])
writeFileSync(join(repo, 'README.md'), 'readme\n')
git(repo, ['add', 'README.md'])
git(repo, ['commit', '-q', '-m', 'initial'])

describe('nodeGit', () => {
  test('a deleted worktree that git still registers is listed as stale and comes back on its branch in place', async () => {
    const path = join(scratch, 'trees', 'feature')
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', path])
    rmSync(path, { recursive: true, force: true })

    const listed = await nodeGit.worktreesOf(repo)
    await nodeGit.addWorktree({ repo, path, branch: 'feature' })

    expect({
      listed,
      restored: { entries: readdirSync(path).toSorted(), branch: git(path, ['rev-parse', '--abbrev-ref', 'HEAD']) },
    }).toEqual({
      listed: [
        { path: repo, branch: 'main', prunable: false },
        { path, branch: 'feature', prunable: true },
      ],
      restored: { entries: ['.git', 'README.md'], branch: 'feature' },
    })
  })

  test('branches are found by exact name, the main repo is found from inside a worktree, and a plain folder has neither', async () => {
    const path = join(scratch, 'trees', 'other')
    git(repo, ['worktree', 'add', '-q', '-b', 'other', path])
    const plain = join(scratch, 'plain')
    mkdirSync(plain)

    expect({
      other: await nodeGit.branchExists({ repo, branch: 'other' }),
      prefix: await nodeGit.branchExists({ repo, branch: 'oth' }),
      fromWorktree: await nodeGit.mainRepoOf(path),
      fromRepo: await nodeGit.mainRepoOf(repo),
      fromPlain: await nodeGit.mainRepoOf(plain),
      plainWorktrees: await nodeGit.worktreesOf(plain),
    }).toEqual({ other: true, prefix: false, fromWorktree: repo, fromRepo: repo, fromPlain: null, plainWorktrees: null })
  })

  test('lists all remotes, and the remotes that have a branch by its exact name leaving out Paseo pull-request remotes', async () => {
    git(repo, ['branch', 'pushed/only'])
    const clone = join(scratch, 'clone')
    const second = join(scratch, 'second')
    git(scratch, ['clone', '-q', repo, clone])
    git(scratch, ['clone', '-q', repo, second])
    git(second, ['branch', 'second-only'])
    git(second, ['branch', 'pushed/only', 'origin/pushed/only'])
    git(clone, ['remote', 'add', 'upstream', second])
    git(clone, ['remote', 'add', 'paseo-pr-7', second])
    git(clone, ['fetch', '-q', 'upstream'])
    git(clone, ['fetch', '-q', 'paseo-pr-7'])
    const remotes = (branch: string) => nodeGit.remotesWithBranch({ repo: clone, branch })

    expect({
      onBoth: await remotes('pushed/only'),
      onUpstream: await remotes('second-only'),
      prefix: await remotes('pushed'),
      unknown: await remotes('nope'),
      notARepo: await nodeGit.remotesWithBranch({ repo: join(scratch, 'plain'), branch: 'main' }),
      allRemotes: await nodeGit.remotesOf(clone),
      noRemotes: await nodeGit.remotesOf(repo),
      notARepoRemotes: await nodeGit.remotesOf(join(scratch, 'plain')),
    }).toEqual({ onBoth: ['origin', 'upstream'], onUpstream: ['upstream'], prefix: [], unknown: [], notARepo: [], allRemotes: ['origin', 'paseo-pr-7', 'upstream'], noRemotes: [], notARepoRemotes: [] })
  })
  test('asks a remote for a branch by its exact name, and tells a branch that is not there from a remote that cannot be reached', async () => {
    const origin = join(scratch, 'origin.git')
    const local = join(scratch, 'asking')
    git(scratch, ['init', '-q', '--bare', origin])
    git(scratch, ['clone', '-q', repo, local])
    git(local, ['remote', 'set-url', 'origin', origin])
    git(local, ['push', '-q', 'origin', 'main:shipped', 'main:nested/refs/heads/inner'])
    git(local, ['remote', 'add', 'gone', join(scratch, 'no-such-remote.git')])
    const stateOf = (branch: string, remote = 'origin') => nodeGit.remoteBranchStateOf({ repo: local, remote, branch })

    expect({
      shipped: await stateOf('shipped'),
      deleted: await stateOf('never-pushed'),
      onlyAsSuffix: await stateOf('inner'),
      prefix: await stateOf('ship'),
      unreachable: await stateOf('shipped', 'gone'),
      unknownRemote: await stateOf('shipped', 'nope'),
    }).toEqual({
      shipped: RemoteBranchState.Present,
      deleted: RemoteBranchState.Absent,
      onlyAsSuffix: RemoteBranchState.Absent,
      prefix: RemoteBranchState.Absent,
      unreachable: RemoteBranchState.Unreachable,
      unknownRemote: RemoteBranchState.Unreachable,
    })
  })

  test('asks an SSH remote with ssh in batch mode, so ssh never waits for a host key or passphrase prompt, and keeps a custom ssh command', async () => {
    const bin = join(scratch, 'fake-ssh-bin')
    const log = join(scratch, 'fake-ssh.log')
    mkdirSync(bin)
    writeFileSync(join(bin, 'ssh'), `#!/bin/sh\necho "ssh $*" >> '${log}'\nexit 255\n`, { mode: 0o755 })
    writeFileSync(join(bin, 'custom-ssh'), `#!/bin/sh\necho "custom-ssh $*" >> '${log}'\nexit 255\n`, { mode: 0o755 })
    const asking = join(scratch, 'asking-ssh')
    git(scratch, ['clone', '-q', repo, asking])
    git(asking, ['remote', 'set-url', 'origin', 'ssh://git@example.invalid/repo.git'])
    const saved = { PATH: process.env.PATH, GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND, GIT_SSH: process.env.GIT_SSH }
    const ask = async (sshCommand: string | undefined) => {
      process.env.PATH = `${bin}:${saved.PATH ?? ''}`
      delete process.env.GIT_SSH
      if (sshCommand === undefined) delete process.env.GIT_SSH_COMMAND
      else process.env.GIT_SSH_COMMAND = sshCommand
      try {
        return await nodeGit.remoteBranchStateOf({ repo: asking, remote: 'origin', branch: 'main' })
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    }

    const states = [await ask(undefined), await ask('custom-ssh -i key')]
    const invocations = readFileSync(log, 'utf8').trim().split('\n')
    const prefixes = [...new Set(invocations.map((line) => line.slice(0, line.indexOf(' -oBatchMode=yes '))))]

    expect({ states, prefixes, everyInBatchMode: invocations.every((line) => line.includes(' -oBatchMode=yes ')) }).toEqual({
      states: [RemoteBranchState.Unreachable, RemoteBranchState.Unreachable],
      prefixes: ['ssh', 'custom-ssh -i key'],
      everyInBatchMode: true,
    })
  })

  test('gives up on a remote that does not answer in time and calls it unreachable', async () => {
    const hanging = join(scratch, 'hanging')
    git(scratch, ['clone', '-q', repo, hanging])
    git(hanging, ['config', 'remote.origin.uploadpack', 'sleep 5; git-upload-pack'])
    const startedAt = Date.now()

    const state = await remoteBranchStateOf({ repo: hanging, remote: 'origin', branch: 'main', timeoutMs: 300 })

    expect({ state, quick: Date.now() - startedAt < 2_000 }).toEqual({ state: RemoteBranchState.Unreachable, quick: true })
  })
})
