import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { RecoveryKind } from '../shared/contracts'
import { type AddWorktreeRequest, applyRecovery, type GitPort, type GitWorktree, PaseoBranchRestore, paseoBranchRestoreOf, planRecovery, RemoteBranchState, type RecoveryHints } from '../server/directory-recovery'
import { parseWorktrees } from '../server/git'
import { scratchDir } from './fixtures'

const scratch = realpathSync(scratchDir('session-opener-recovery-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

interface FakeGitInput {
  worktreesByRepo?: Record<string, GitWorktree[]>
  branchesByRepo?: Record<string, string[]>
  remoteBranchesByRepo?: Record<string, Record<string, string[]>>
  originHeadsByRepo?: Record<string, string[] | null>
  mainRepoByDirectory?: Record<string, string>
  calls?: string[]
  onAddWorktree?: (request: AddWorktreeRequest) => void
}

function fakeGit({ worktreesByRepo = {}, branchesByRepo = {}, remoteBranchesByRepo = {}, originHeadsByRepo = {}, mainRepoByDirectory = {}, calls = [], onAddWorktree }: FakeGitInput): GitPort {
  return {
    worktreesOf: async (repo) => {
      calls.push(`worktreesOf ${repo}`)
      return worktreesByRepo[repo] ?? null
    },
    branchExists: async ({ repo, branch }) => (branchesByRepo[repo] ?? []).includes(branch),
    remotesWithBranch: async ({ repo, branch }) =>
      Object.entries(remoteBranchesByRepo[repo] ?? {})
        .filter(([, branches]) => branches.includes(branch))
        .map(([remote]) => remote),
    remotesOf: async (repo) => Object.keys(remoteBranchesByRepo[repo] ?? {}),
    mainRepoOf: async (directory) => mainRepoByDirectory[directory] ?? null,
    addWorktree: async (request) => {
      calls.push(`addWorktree ${request.repo} ${request.path} ${request.branch}`)
      onAddWorktree?.(request)
    },
    remoteBranchStateOf: async ({ repo, remote, branch }) => {
      calls.push(`remoteBranchStateOf ${remote} ${branch}`)
      const heads = remote === 'origin' ? originHeadsByRepo[repo] : []
      if (heads === null) return RemoteBranchState.Unreachable
      return (heads ?? []).includes(branch) ? RemoteBranchState.Present : RemoteBranchState.Absent
    },
  }
}

const noHints: RecoveryHints = { branch: null, worktreeRoot: null, branchRepos: [], registrationRepos: [] }
const repo = join(scratch, 'repo')
mkdirSync(repo, { recursive: true })

function missing(name: string): string {
  return join(scratch, 'gone', name)
}

function registration(path: string, branch: string | null, prunable = true): GitWorktree {
  return { path, branch, prunable }
}

describe('planRecovery', () => {
  test('a directory that exists needs nothing and asks git nothing', async () => {
    const calls: string[] = []

    expect(await planRecovery({ path: repo, hints: { ...noHints, registrationRepos: [repo] }, git: fakeGit({ calls }) })).toEqual({ kind: RecoveryKind.Present })
    expect(calls).toEqual([])
  })

  test('a deleted worktree that its repo still registers comes back on its branch while the branch exists', async () => {
    const path = missing('registered')
    const git = fakeGit({ worktreesByRepo: { [repo]: [registration(repo, 'main', false), registration(path, 'feature')] }, branchesByRepo: { [repo]: ['main', 'feature'] } })

    expect(await planRecovery({ path, hints: { ...noHints, registrationRepos: ['/elsewhere', repo] }, git })).toEqual({ kind: RecoveryKind.Worktree, repo, branch: 'feature', root: path })
  })

  test('a registered worktree whose branch was deleted becomes an empty folder', async () => {
    const path = missing('branch-deleted')
    const git = fakeGit({ worktreesByRepo: { [repo]: [registration(path, 'feature')] }, branchesByRepo: { [repo]: ['main'] } })

    expect(await planRecovery({ path, hints: { ...noHints, registrationRepos: [repo] }, git })).toEqual({ kind: RecoveryKind.EmptyFolder })
  })

  test('a branch checked out in another live worktree is never taken, a stale registration elsewhere does not count', async () => {
    const path = missing('taken')
    const plan = (prunable: boolean) =>
      planRecovery({
        path,
        hints: { ...noHints, registrationRepos: [repo] },
        git: fakeGit({ worktreesByRepo: { [repo]: [registration(path, 'feature'), registration(join(scratch, 'other'), 'feature', prunable)] }, branchesByRepo: { [repo]: ['feature'] } }),
      })

    expect([await plan(false), await plan(true)]).toEqual([{ kind: RecoveryKind.EmptyFolder }, { kind: RecoveryKind.Worktree, repo, branch: 'feature', root: path }])
  })

  test('without a registration, the branch Paseo recorded is used only in the repos Paseo names for the workspace', async () => {
    const path = missing('unregistered')
    const git = fakeGit({ worktreesByRepo: { [repo]: [registration(repo, 'main', false)] }, branchesByRepo: { [repo]: ['main', 'feature'] } })
    const recorded = { ...noHints, worktreeRoot: path }

    expect([
      await planRecovery({ path, hints: { ...recorded, branch: 'feature', branchRepos: [repo] }, git }),
      await planRecovery({ path, hints: { ...recorded, branch: 'feature', registrationRepos: [repo] }, git }),
      await planRecovery({ path, hints: { ...recorded, branch: 'gone', branchRepos: [repo] }, git }),
      await planRecovery({ path, hints: { ...recorded, branch: 'main', branchRepos: [repo] }, git }),
    ]).toEqual([{ kind: RecoveryKind.Worktree, repo, branch: 'feature', root: path }, { kind: RecoveryKind.EmptyFolder }, { kind: RecoveryKind.EmptyFolder }, { kind: RecoveryKind.EmptyFolder }])
  })

  test('the branch Paseo recorded is added at the worktree root Paseo recorded, never at a directory below it, and only when that root is gone too', async () => {
    const root = missing('recorded-root')
    const path = join(root, 'app')
    const git = fakeGit({ worktreesByRepo: { [repo]: [registration(repo, 'main', false)] }, branchesByRepo: { [repo]: ['main', 'feature'] } })
    const plan = (worktreeRoot: string | null) => planRecovery({ path, hints: { ...noHints, branch: 'feature', worktreeRoot, branchRepos: [repo] }, git })

    expect([await plan(root), await plan(null), await plan(missing('other-root')), await plan(scratch)]).toEqual([
      { kind: RecoveryKind.Worktree, repo, branch: 'feature', root },
      { kind: RecoveryKind.EmptyFolder },
      { kind: RecoveryKind.EmptyFolder },
      { kind: RecoveryKind.EmptyFolder },
    ])
  })

  test('a directory below a deleted registered worktree brings back the whole worktree at its registered root', async () => {
    const root = missing('feature-tree')
    const path = join(root, 'packages', 'api')
    const git = fakeGit({ worktreesByRepo: { [repo]: [registration(repo, 'main', false), registration(root, 'feature')] }, branchesByRepo: { [repo]: ['main', 'feature'] } })

    expect(await planRecovery({ path, hints: { ...noHints, registrationRepos: [repo] }, git })).toEqual({ kind: RecoveryKind.Worktree, repo, branch: 'feature', root })
  })

  test('the deepest deleted registration above the directory wins, and a registration still on disk is never added again', async () => {
    const outer = missing('outer')
    const inner = join(outer, 'nested-tree')
    const path = join(inner, 'src')
    const below = join(repo, 'deleted-subdir')
    const git = fakeGit({
      worktreesByRepo: { [repo]: [registration(repo, 'main', false), registration(outer, 'outer'), registration(inner, 'inner')] },
      branchesByRepo: { [repo]: ['main', 'outer', 'inner'] },
    })

    expect([await planRecovery({ path, hints: { ...noHints, registrationRepos: [repo] }, git }), await planRecovery({ path: below, hints: { ...noHints, registrationRepos: [repo] }, git })]).toEqual([
      { kind: RecoveryKind.Worktree, repo, branch: 'inner', root: inner },
      { kind: RecoveryKind.EmptyFolder },
    ])
  })

  test('the repo of the nearest existing parent directory is searched for a registration too', async () => {
    const parent = join(repo, '.claude', 'worktrees')
    mkdirSync(parent, { recursive: true })
    const path = join(parent, 'nested', 'deep')
    const git = fakeGit({ worktreesByRepo: { [repo]: [registration(path, 'nested')] }, branchesByRepo: { [repo]: ['nested'] }, mainRepoByDirectory: { [parent]: repo } })

    expect(await planRecovery({ path, hints: noHints, git })).toEqual({ kind: RecoveryKind.Worktree, repo, branch: 'nested', root: path })
  })

  test('a registration matches the missing directory through a symlinked parent', async () => {
    const path = missing('linked')
    const viaTmp = path.replace(/^\/private\//, '/')
    const git = fakeGit({ worktreesByRepo: { [repo]: [registration(path, 'feature')] }, branchesByRepo: { [repo]: ['feature'] } })

    expect(await planRecovery({ path: viaTmp, hints: { ...noHints, registrationRepos: [repo] }, git })).toEqual({ kind: RecoveryKind.Worktree, repo, branch: 'feature', root: path })
  })
})

describe('applyRecovery', () => {
  test('a file or a dangling symlink in the path is never removed when creating the folder or the worktree below it fails', async () => {
    const parent = join(scratch, 'occupied')
    mkdirSync(parent, { recursive: true })
    const file = join(parent, 'notes.md')
    writeFileSync(file, 'notes\n')
    const link = join(parent, 'code')
    symlinkSync(join(scratch, 'unmounted-disk'), link)
    const calls: string[] = []
    const git = fakeGit({ calls })
    const attempts = [
      applyRecovery({ path: join(file, 'project'), recovery: { kind: RecoveryKind.EmptyFolder }, git }),
      applyRecovery({ path: join(link, 'project', 'app'), recovery: { kind: RecoveryKind.EmptyFolder }, git }),
      applyRecovery({ path: join(link, 'trees', 'feature'), recovery: { kind: RecoveryKind.Worktree, repo, branch: 'feature', root: join(link, 'trees', 'feature') }, git }),
      applyRecovery({ path: join(file, 'feature'), recovery: { kind: RecoveryKind.Worktree, repo, branch: 'feature', root: join(file, 'feature') }, git }),
    ]

    const outcomes = await Promise.all(attempts.map((attempt) => attempt.then(() => 'created', () => 'failed')))

    expect({ outcomes, file: readFileSync(file, 'utf8'), link: lstatSync(link).isSymbolicLink() ? readlinkSync(link) : null, calls }).toEqual({
      outcomes: ['failed', 'failed', 'failed', 'failed'],
      file: 'notes\n',
      link: join(scratch, 'unmounted-disk'),
      calls: [],
    })
  })

  test('a worktree root that is a dangling symlink is left in place when git refuses to add the worktree there', async () => {
    const parent = join(scratch, 'linked-root')
    mkdirSync(parent, { recursive: true })
    const root = join(parent, 'feature')
    symlinkSync(join(scratch, 'unmounted-tree'), root)
    const git = fakeGit({
      onAddWorktree: () => {
        throw new Error("git worktree add failed: 'feature' already exists")
      },
    })

    const attempt = applyRecovery({ path: join(root, 'app'), recovery: { kind: RecoveryKind.Worktree, repo, branch: 'feature', root }, git })

    await expect(attempt).rejects.toThrow('already exists')
    expect({ link: lstatSync(root).isSymbolicLink() ? readlinkSync(root) : null, parent: existsSync(parent) }).toEqual({ link: join(scratch, 'unmounted-tree'), parent: true })
  })

  test('a worktree that fails half-way leaves nothing behind: the folders it created are removed and the existing parent is kept', async () => {
    const parent = join(scratch, 'half-way')
    mkdirSync(parent, { recursive: true })
    const root = join(parent, 'trees', 'feature')
    const git = fakeGit({
      onAddWorktree: ({ path }) => {
        mkdirSync(path, { recursive: true })
        writeFileSync(join(path, 'partial.md'), 'partial\n')
        throw new Error('git worktree add failed: disk full')
      },
    })

    const attempt = applyRecovery({ path: join(root, 'app'), recovery: { kind: RecoveryKind.Worktree, repo, branch: 'feature', root }, git })

    await expect(attempt).rejects.toThrow('git worktree add failed: disk full')
    expect({ created: existsSync(join(parent, 'trees')), parent: existsSync(parent) }).toEqual({ created: false, parent: true })
  })

  test('undoing an applied recovery removes only what it created, a present directory and a Paseo restore have nothing to undo', async () => {
    const parent = join(scratch, 'undo')
    mkdirSync(parent, { recursive: true })
    const folder = join(parent, 'new', 'nested')

    const applied = [
      await applyRecovery({ path: folder, recovery: { kind: RecoveryKind.EmptyFolder }, git: fakeGit({}) }),
      await applyRecovery({ path: parent, recovery: { kind: RecoveryKind.Present }, git: fakeGit({}) }),
      await applyRecovery({ path: join(parent, 'by-paseo'), recovery: { kind: RecoveryKind.PaseoWorktree, branch: 'feature', originUnreachable: false }, git: fakeGit({}) }),
    ]
    const createdBeforeUndo = existsSync(folder)
    mkdirSync(join(parent, 'by-paseo'))
    for (const { undo } of applied) await undo()

    expect({ createdBeforeUndo, created: existsSync(join(parent, 'new')), parent: existsSync(parent), byPaseo: existsSync(join(parent, 'by-paseo')) }).toEqual({ createdBeforeUndo: true, created: false, parent: true, byPaseo: true })
  })

  test('an empty folder is created with its missing parents, a worktree is added from its repo, a present directory or a Paseo restore is left alone', async () => {
    const calls: string[] = []
    const git = fakeGit({ calls })
    const folder = missing(join('folder', 'nested'))
    const byPaseo = missing('by-paseo')

    await applyRecovery({ path: folder, recovery: { kind: RecoveryKind.EmptyFolder }, git })
    await applyRecovery({ path: missing('tree'), recovery: { kind: RecoveryKind.Worktree, repo, branch: 'feature', root: missing('tree') }, git })
    await applyRecovery({ path: repo, recovery: { kind: RecoveryKind.Present }, git })
    await applyRecovery({ path: byPaseo, recovery: { kind: RecoveryKind.PaseoWorktree, branch: 'feature', originUnreachable: false }, git })

    expect({ folder: existsSync(folder), byPaseo: existsSync(byPaseo), calls }).toEqual({ folder: true, byPaseo: false, calls: [`addWorktree ${repo} ${missing('tree')} feature`] })
  })

  test('a worktree is added at its root and the directory below it is created when the branch does not have it', async () => {
    const calls: string[] = []
    const root = missing('rooted')
    const path = join(root, 'packages', 'api')

    await applyRecovery({ path, recovery: { kind: RecoveryKind.Worktree, repo, branch: 'feature', root }, git: fakeGit({ calls }) })

    expect({ calls, created: existsSync(path) }).toEqual({ calls: [`addWorktree ${repo} ${root} feature`], created: true })
  })
})

describe('paseoBranchRestoreOf', () => {
  test('mirrors the checks Paseo makes before it restores a branch without origin: a local branch, or one remote alone with it, and never one checked out in a live worktree', async () => {
    const live = join(scratch, 'live-tree')
    const calls: string[] = []
    const git = fakeGit({
      worktreesByRepo: { [repo]: [registration(repo, 'main', false), registration(live, 'taken', false), registration(missing('stale'), 'stale-checkout')] },
      branchesByRepo: { [repo]: ['main', 'local', 'taken', 'stale-checkout', 'feat/x'] },
      remoteBranchesByRepo: { [repo]: { upstream: ['one-remote', 'two-remotes', 'taken-remote'], fork: ['two-remotes'] } },
      calls,
    })
    const restoreOf = (branch: string, at = repo) => paseoBranchRestoreOf({ repo: at, branch, git })

    expect({
      local: await restoreOf('local'),
      oneRemote: await restoreOf('one-remote'),
      twoRemotes: await restoreOf('two-remotes'),
      prefixOfLocal: await restoreOf('feat'),
      unknown: await restoreOf('nope'),
      checkedOutLive: await restoreOf('taken'),
      checkedOutInMain: await restoreOf('main'),
      checkedOutStale: await restoreOf('stale-checkout'),
      notARepo: await restoreOf('local', join(scratch, 'not-a-repo')),
      askedARemote: calls.some((call) => call.startsWith('remoteBranchStateOf')),
    }).toEqual({
      local: PaseoBranchRestore.Restorable,
      oneRemote: PaseoBranchRestore.Restorable,
      twoRemotes: PaseoBranchRestore.Refused,
      prefixOfLocal: PaseoBranchRestore.Refused,
      unknown: PaseoBranchRestore.Refused,
      checkedOutLive: PaseoBranchRestore.Refused,
      checkedOutInMain: PaseoBranchRestore.Refused,
      checkedOutStale: PaseoBranchRestore.Restorable,
      notARepo: PaseoBranchRestore.Refused,
      askedARemote: false,
    })
  })

  test('with an origin remote a branch missing locally is left to Paseo only when origin has it, by its only tracking ref or by asking origin; a branch merged and deleted there is refused even while stale tracking refs of origin and another remote remain, and an origin that cannot be reached is reported as such', async () => {
    const offline = join(scratch, 'offline-repo')
    const calls: string[] = []
    const git = fakeGit({
      worktreesByRepo: { [repo]: [registration(repo, 'main', false), registration(join(scratch, 'live-tree'), 'taken', false)], [offline]: [registration(offline, 'main', false)] },
      branchesByRepo: { [repo]: ['main', 'taken'], [offline]: ['main'] },
      remoteBranchesByRepo: { [repo]: { origin: ['on-origin', 'everywhere', 'stale-on-origin'], upstream: ['everywhere', 'upstream-only', 'merged-elsewhere', 'stale-on-origin'], fork: ['merged-elsewhere'] }, [offline]: { origin: [], upstream: ['upstream-only'] } },
      originHeadsByRepo: { [repo]: ['pushed-not-fetched', 'taken', 'everywhere'], [offline]: null },
      calls,
    })
    const restoreOf = (branch: string, at = repo) => paseoBranchRestoreOf({ repo: at, branch, git })

    expect({
      onOrigin: await restoreOf('on-origin'),
      onOriginAndUpstream: await restoreOf('everywhere'),
      staleOnOriginAndUpstream: await restoreOf('stale-on-origin'),
      upstreamOnly: await restoreOf('upstream-only'),
      pushedNotFetched: await restoreOf('pushed-not-fetched'),
      mergedAndDeleted: await restoreOf('merged'),
      mergedButOnTwoOtherRemotes: await restoreOf('merged-elsewhere'),
      checkedOut: await restoreOf('taken'),
      originUnreachable: await restoreOf('feature', offline),
      originUnreachableButOneRemote: await restoreOf('upstream-only', offline),
      askedOrigin: calls.filter((call) => call.startsWith('remoteBranchStateOf')),
    }).toEqual({
      onOrigin: PaseoBranchRestore.Restorable,
      onOriginAndUpstream: PaseoBranchRestore.Restorable,
      staleOnOriginAndUpstream: PaseoBranchRestore.Refused,
      upstreamOnly: PaseoBranchRestore.Restorable,
      pushedNotFetched: PaseoBranchRestore.Restorable,
      mergedAndDeleted: PaseoBranchRestore.Refused,
      mergedButOnTwoOtherRemotes: PaseoBranchRestore.Refused,
      checkedOut: PaseoBranchRestore.Refused,
      originUnreachable: PaseoBranchRestore.OriginUnreachable,
      originUnreachableButOneRemote: PaseoBranchRestore.Restorable,
      askedOrigin: [
        'remoteBranchStateOf origin everywhere',
        'remoteBranchStateOf origin stale-on-origin',
        'remoteBranchStateOf origin pushed-not-fetched',
        'remoteBranchStateOf origin merged',
        'remoteBranchStateOf origin merged-elsewhere',
        'remoteBranchStateOf origin feature',
      ],
    })
  })
})

describe('parseWorktrees', () => {
  test('reads path, branch and staleness of each worktree, a detached one has no branch', () => {
    const porcelain = [
      'worktree /repo\nHEAD 1111\nbranch refs/heads/main',
      'worktree /wt/feature\nHEAD 2222\nbranch refs/heads/feature/x\nprunable gitdir file points to non-existent location',
      'worktree /wt/detached\nHEAD 3333\ndetached',
      '',
    ].join('\n\n')

    expect(parseWorktrees(porcelain)).toEqual([
      { path: '/repo', branch: 'main', prunable: false },
      { path: '/wt/feature', branch: 'feature/x', prunable: true },
      { path: '/wt/detached', branch: null, prunable: false },
    ])
  })
})
