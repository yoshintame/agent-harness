import { realpathSync } from 'node:fs'
import { lstat, mkdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

import { uniq } from 'es-toolkit'
import { match, P } from 'ts-pattern'

import { type DirectoryRecovery, RecoveryKind } from '../shared/contracts'

const PASEO_FETCH_REMOTE = 'origin'

export interface GitWorktree {
  path: string
  branch: string | null
  prunable: boolean
}

export interface AddWorktreeRequest {
  repo: string
  path: string
  branch: string
}

export interface BranchRequest {
  repo: string
  branch: string
}

export interface RemoteBranchRequest extends BranchRequest {
  remote: string
}

export enum RemoteBranchState {
  Present = 'present',
  Absent = 'absent',
  Unreachable = 'unreachable',
}

export enum PaseoBranchRestore {
  Restorable = 'restorable',
  OriginUnreachable = 'origin-unreachable',
  Refused = 'refused',
}

export interface GitPort {
  worktreesOf(repo: string): Promise<GitWorktree[] | null>
  branchExists(request: BranchRequest): Promise<boolean>
  remotesWithBranch(request: BranchRequest): Promise<string[]>
  remotesOf(repo: string): Promise<string[]>
  mainRepoOf(directory: string): Promise<string | null>
  addWorktree(request: AddWorktreeRequest): Promise<void>
  remoteBranchStateOf(request: RemoteBranchRequest): Promise<RemoteBranchState>
}

export interface RecoveryHints {
  branch: string | null
  worktreeRoot: string | null
  branchRepos: string[]
  registrationRepos: string[]
}

export interface RecoveryPlanRequest {
  path: string
  hints: RecoveryHints
}

export interface RecoveryRequest {
  path: string
  recovery: DirectoryRecovery
}

export interface AppliedRecovery {
  undo(): Promise<void>
}

export interface DirectoryPort {
  exists(path: string): Promise<boolean>
  plan(request: RecoveryPlanRequest): Promise<DirectoryRecovery>
  apply(request: RecoveryRequest): Promise<AppliedRecovery>
  paseoBranchRestoreOf(request: BranchRequest): Promise<PaseoBranchRestore>
}

export function directoryPortOf(git: GitPort): DirectoryPort {
  return {
    exists: isDirectory,
    plan: ({ path, hints }) => planRecovery({ path, hints, git }),
    apply: ({ path, recovery }) => applyRecovery({ path, recovery, git }),
    paseoBranchRestoreOf: ({ repo, branch }) => paseoBranchRestoreOf({ repo, branch, git }),
  }
}

export interface PlanRecoveryInput extends RecoveryPlanRequest {
  git: GitPort
}

export async function planRecovery({ path, hints, git }: PlanRecoveryInput): Promise<DirectoryRecovery> {
  if (await isDirectory(path)) return { kind: RecoveryKind.Present }

  const ancestorRepo = await nearestExistingAncestor(path).then((ancestor) => (ancestor === null ? null : git.mainRepoOf(ancestor)))
  const registrationRepos = uniq([...hints.branchRepos, ...hints.registrationRepos, ...(ancestorRepo === null ? [] : [ancestorRepo])].map((repo) => resolve(repo)))
  const registered = await firstMatch(registrationRepos, (repo) => registeredWorktreeOf({ repo, path, git }))
  if (registered !== null) return registered

  const { branch, worktreeRoot } = hints
  const root = worktreeRoot !== null && containsPath(worktreeRoot, path) && !(await isDirectory(worktreeRoot)) ? worktreeRoot : null
  if (branch === null || root === null) return { kind: RecoveryKind.EmptyFolder }

  const fromBranch = await firstMatch(uniq(hints.branchRepos.map((repo) => resolve(repo))), (repo) => worktreeOnBranch({ repo, root, branch, git }))

  return fromBranch ?? { kind: RecoveryKind.EmptyFolder }
}

export interface ApplyRecoveryInput extends RecoveryRequest {
  git: GitPort
}

export async function applyRecovery({ path, recovery, git }: ApplyRecoveryInput): Promise<AppliedRecovery> {
  const created = await match(recovery)
    .with({ kind: P.union(RecoveryKind.Present, RecoveryKind.PaseoWorktree) }, async () => [])
    .with({ kind: RecoveryKind.EmptyFolder }, async () => [await mkdir(path, { recursive: true })])
    .with({ kind: RecoveryKind.Worktree }, ({ repo, branch, root }) => addWorktreeAt({ path, repo, branch, root, git }))
    .exhaustive()

  return { undo: () => removeCreated(created) }
}

interface AddWorktreeAtInput extends AddWorktreeRequest {
  root: string
  git: GitPort
}

async function addWorktreeAt({ path, repo, branch, root, git }: AddWorktreeAtInput): Promise<(string | undefined)[]> {
  const createdParent = await mkdir(dirname(root), { recursive: true })
  const rootExisted = await entryExists(root)
  const created = [rootExisted ? undefined : root, createdParent]

  try {
    await git.addWorktree({ repo, path: root, branch })
    return [await mkdir(path, { recursive: true }), ...created]
  } catch (error) {
    await removeCreated(created)
    throw error
  }
}

async function removeCreated(created: (string | undefined)[]): Promise<void> {
  for (const path of created) {
    if (path !== undefined) await rm(path, { recursive: true, force: true })
  }
}

async function entryExists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  )
}

export interface PaseoBranchRestoreInput extends BranchRequest {
  git: GitPort
}

export async function paseoBranchRestoreOf({ repo, branch, git }: PaseoBranchRestoreInput): Promise<PaseoBranchRestore> {
  const worktrees = await git.worktreesOf(repo)
  if (worktrees === null || worktrees.some((worktree) => worktree.branch === branch && !worktree.prunable)) return PaseoBranchRestore.Refused
  if (await git.branchExists({ repo, branch })) return PaseoBranchRestore.Restorable

  const tracking = await git.remotesWithBranch({ repo, branch })
  if (tracking.length === 1 || tracking.includes(PASEO_FETCH_REMOTE)) return PaseoBranchRestore.Restorable
  if (!(await git.remotesOf(repo)).includes(PASEO_FETCH_REMOTE)) return PaseoBranchRestore.Refused

  return match(await git.remoteBranchStateOf({ repo, remote: PASEO_FETCH_REMOTE, branch }))
    .with(RemoteBranchState.Present, () => PaseoBranchRestore.Restorable)
    .with(RemoteBranchState.Absent, () => PaseoBranchRestore.Refused)
    .with(RemoteBranchState.Unreachable, () => PaseoBranchRestore.OriginUnreachable)
    .exhaustive()
}

export async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  )
}

interface RepoPathInput {
  repo: string
  path: string
  git: GitPort
}

async function registeredWorktreeOf({ repo, path, git }: RepoPathInput): Promise<DirectoryRecovery | null> {
  const worktrees = await git.worktreesOf(repo)
  if (worktrees === null) return null
  const above = worktrees.filter((worktree) => containsPath(worktree.path, path)).toSorted((left, right) => canonicalPathOf(right.path).length - canonicalPathOf(left.path).length)
  const gone = await firstMatch(above, async (worktree) => ((await isDirectory(worktree.path)) ? null : worktree))
  if (gone === null || gone.branch === null) return null

  return worktreeOnBranch({ repo, root: gone.path, branch: gone.branch, git, worktrees })
}

interface WorktreeOnBranchInput {
  repo: string
  root: string
  branch: string
  git: GitPort
  worktrees?: GitWorktree[] | null
}

async function worktreeOnBranch({ repo, root, branch, git, worktrees }: WorktreeOnBranchInput): Promise<DirectoryRecovery | null> {
  const listed = worktrees ?? (await git.worktreesOf(repo))
  if (listed === null || !(await git.branchExists({ repo, branch }))) return null
  const checkedOutElsewhere = listed.some((worktree) => worktree.branch === branch && !worktree.prunable && !samePath(worktree.path, root))

  return checkedOutElsewhere ? null : { kind: RecoveryKind.Worktree, repo, branch, root }
}

async function firstMatch<Item, Result>(items: Item[], find: (item: Item) => Promise<Result | null>): Promise<Result | null> {
  for (const item of items) {
    const found = await find(item)
    if (found !== null) return found
  }

  return null
}

async function nearestExistingAncestor(path: string): Promise<string | null> {
  for (let current = dirname(resolve(path)); ; current = dirname(current)) {
    if (await isDirectory(current)) return current
    if (dirname(current) === current) return null
  }
}

function samePath(left: string, right: string): boolean {
  return canonicalPathOf(left) === canonicalPathOf(right)
}

function containsPath(ancestor: string, path: string): boolean {
  const root = canonicalPathOf(ancestor)
  const inner = canonicalPathOf(path)

  return inner === root || inner.startsWith(root === '/' ? root : `${root}/`)
}

function canonicalPathOf(path: string): string {
  const absolute = resolve(path)
  const missing: string[] = []

  for (let current = absolute; dirname(current) !== current; current = dirname(current)) {
    const real = realPathOrNull(current)
    if (real !== null) return join(real, ...missing)
    missing.unshift(basename(current))
  }

  return absolute
}

function realPathOrNull(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}
