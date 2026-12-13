import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

import type { PaseoAgentHandle, PaseoApi, PaseoWorkspace, PaseoWorkspaceAgentCreateOptions } from '@getpaseo/client@0.21.1'
import type { DaemonClient } from '@getpaseo/client@0.21.1/internal/daemon-client'

import { type ReviewSlot, tryLockFile } from './review-slot.ts'
import { ExitCode, ReviewerExit } from './reviewer-exit.ts'

const WORKSPACE_PAGE_LIMIT = 200
const AGENT_PAGE_LIMIT = 200
const LOCK_POLL_MS = 200
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const
export const REVIEW_TIME_UP = 'review time ran out before a reviewer started'

export class ReviewTimeUp extends ReviewerExit {
  public constructor() {
    super(ExitCode.ReviewFailed, REVIEW_TIME_UP)
  }
}

export interface WorkspaceSession {
  api: {
    agents: Pick<PaseoApi['agents'], 'list'>
    workspaces: Pick<PaseoApi['workspaces'], 'list' | 'ref' | 'create' | 'archive'>
    projects: Pick<PaseoApi['projects'], 'list'>
  }
  daemon: Pick<DaemonClient, 'addProject'>
}

export interface ReviewPlacement {
  createAgent: (options: PaseoWorkspaceAgentCreateOptions) => Promise<PaseoAgentHandle>
  signal: AbortSignal
}

export interface WithReviewWorkspaceInput {
  session: WorkspaceSession
  worktree: string
  ownWorkspaceId: string | null
  callerAgentId: string | null
  lockDir: string
  deadline: number
}

interface PlacedWorkspace {
  workspace: PaseoWorkspace
  created: boolean
}

interface HeldPlacement extends PlacedWorkspace {
  lock: ReviewSlot | null
}

export async function withReviewWorkspace<T>(input: WithReviewWorkspaceInput, use: (placement: ReviewPlacement) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const stops = STOP_SIGNALS.map((signal) => ({
    signal,
    stop: () => controller.abort(new ReviewerExit(ExitCode.ReviewFailed, `review interrupted by ${signal}`)),
  }))
  for (const { signal, stop } of stops) process.once(signal, stop)
  const state: { placing: Promise<HeldPlacement> | null } = { placing: null }

  const createAgent = async (options: PaseoWorkspaceAgentCreateOptions) => {
    state.placing ??= placeUnderLock({ ...input, signal: controller.signal })
    const placed = await state.placing
    controller.signal.throwIfAborted()
    if (Date.now() >= input.deadline) throw new ReviewTimeUp()
    const agent = await input.session.api.workspaces.ref(placed.workspace).agents.create(options)
    releaseLock(placed)

    return agent
  }

  try {
    return await use({ createAgent, signal: controller.signal })
  } finally {
    for (const { signal, stop } of stops) process.off(signal, stop)
    const placed = await state.placing?.catch(() => null)
    if (placed?.lock) {
      try {
        await discardWorkspace({ session: input.session, workspace: placed.workspace })
      } finally {
        releaseLock(placed)
      }
    }
  }
}

function releaseLock(placed: HeldPlacement): void {
  placed.lock?.release()
  placed.lock = null
}

interface PlaceUnderLockInput extends WithReviewWorkspaceInput {
  signal: AbortSignal
}

async function placeUnderLock({ lockDir, deadline, signal, ...input }: PlaceUnderLockInput): Promise<HeldPlacement> {
  let lock: ReviewSlot | null = null

  try {
    const mainRoot = readMainRepoRoot(input.worktree)
    if (mainRoot === null) throw new ReviewerExit(ExitCode.ReviewFailed, `cannot determine the main checkout of the repository for ${input.worktree}`)

    lock = await acquireLock({ path: join(lockDir, `workspace-${hashPath(mainRoot)}.lock`), deadline, signal })
    const placed = await findOrCreateWorkspace({ ...input, mainRoot })
    if (placed.created) return { ...placed, lock }
    lock.release()

    return { ...placed, lock: null }
  } catch (error) {
    lock?.release()
    if (error instanceof ReviewerExit) throw error
    throw new ReviewerExit(ExitCode.ReviewFailed, `cannot prepare a Paseo workspace for ${input.worktree}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

interface AcquireLockInput {
  path: string
  deadline: number
  signal: AbortSignal
}

async function acquireLock({ path, deadline, signal }: AcquireLockInput): Promise<ReviewSlot> {
  while (true) {
    signal.throwIfAborted()
    const lock = tryLockFile(path)
    if (lock !== null) return lock
    if (Date.now() >= deadline) {
      process.stderr.write(`workspace lock ${path} not acquired before the review deadline\n`)
      throw new ReviewTimeUp()
    }
    await Bun.sleep(LOCK_POLL_MS)
  }
}

interface FindOrCreateWorkspaceInput {
  session: WorkspaceSession
  worktree: string
  mainRoot: string
  ownWorkspaceId: string | null
  callerAgentId: string | null
}

async function findOrCreateWorkspace({
  session,
  worktree,
  mainRoot,
  ownWorkspaceId,
  callerAgentId,
}: FindOrCreateWorkspaceInput): Promise<PlacedWorkspace> {
  const workspaces = await listActiveWorkspaces(session.api.workspaces)
  const own = workspaces.find((workspace) => workspace.id === ownWorkspaceId) ?? null
  const existing = [own, ...workspaces].find(
    (workspace) => workspace !== null && !workspace.archivingAt && isSameDirectory(workspace.workspaceDirectory, worktree),
  )
  if (existing) return { workspace: existing, created: false }

  const projectId = await resolveProjectId({ session, mainRoot, own })
  const handle = await session.api.workspaces.create({
    source: { kind: 'directory', path: worktree, projectId },
    background: true,
    ...(callerAgentId ? { callerAgentId } : {}),
  })
  const workspace = handle.current()
  if (workspace === null) throw new Error(`Paseo daemon returned no created workspace for ${worktree}`)
  process.stderr.write(`workspace: ${workspace.id} created in project ${projectId}\n`)

  return { workspace, created: true }
}

async function listActiveWorkspaces(workspaces: WorkspaceSession['api']['workspaces']): Promise<PaseoWorkspace[]> {
  const entries: PaseoWorkspace[] = []
  let cursor: string | undefined

  do {
    const page = await workspaces.list({ includeBackground: true, page: { limit: WORKSPACE_PAGE_LIMIT, ...(cursor ? { cursor } : {}) } })
    entries.push(...page.entries)
    cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined
  } while (cursor !== undefined)

  return entries
}

interface ResolveProjectIdInput {
  session: WorkspaceSession
  mainRoot: string
  own: PaseoWorkspace | null
}

async function resolveProjectId({ session, mainRoot, own }: ResolveProjectIdInput): Promise<string> {
  if (own?.workspaceDirectory && isSameDirectory(readMainRepoRoot(own.workspaceDirectory), mainRoot)) return own.projectId

  const { projects } = await session.api.projects.list()
  const project = projects.find((candidate) => isSameDirectory(candidate.projectRootPath, mainRoot))
  if (project) return project.projectId

  const added = await session.daemon.addProject(mainRoot)
  if (added.project === null) throw new Error(`Paseo daemon did not create a project for ${mainRoot}: ${added.error ?? 'no error given'}`)
  process.stderr.write(`Paseo project ${added.project.projectId} created for ${mainRoot}\n`)

  return added.project.projectId
}

interface DiscardWorkspaceInput {
  session: WorkspaceSession
  workspace: PaseoWorkspace
}

async function discardWorkspace({ session, workspace }: DiscardWorkspaceInput): Promise<void> {
  if (workspace.worktreeSlug !== undefined) {
    process.stderr.write(`workspace ${workspace.id} kept: it is on a Paseo worktree, archiving would delete the worktree\n`)
    return
  }

  const agentIds = await listWorkspaceAgentIds(session.api.agents, workspace.id).catch((error: unknown) => String(error))
  if (typeof agentIds === 'string') {
    process.stderr.write(`workspace ${workspace.id} kept: cannot check its agents: ${agentIds}\n`)
    return
  }
  if (agentIds.length > 0) {
    process.stderr.write(`workspace ${workspace.id} kept: it already has agents (${agentIds.join(', ')})\n`)
    return
  }

  const result = await session.api.workspaces.archive(workspace.id).catch((error: unknown) => ({ error: String(error) }))
  if (result.error) process.stderr.write(`cannot archive empty workspace ${workspace.id}: ${result.error}\n`)
}

async function listWorkspaceAgentIds(agents: WorkspaceSession['api']['agents'], workspaceId: string): Promise<string[]> {
  const ids: string[] = []
  let cursor: string | undefined

  do {
    const page = await agents.list({
      includeBackground: true,
      filter: { includeArchived: true, includeBackground: true },
      page: { limit: AGENT_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    })
    ids.push(...page.entries.filter(({ agent }) => agent.workspaceId === workspaceId).map(({ agent }) => agent.id))
    cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined
  } while (cursor !== undefined)

  return ids
}

function readMainRepoRoot(dir: string): string | null {
  const result = Bun.spawnSync(['git', '-C', dir, 'worktree', 'list', '--porcelain'], { stdout: 'pipe', stderr: 'pipe' })
  const first = result.exitCode === 0 ? result.stdout.toString().split('\n')[0] : undefined

  return first?.startsWith('worktree ') ? first.slice('worktree '.length) : null
}

function hashPath(path: string): string {
  return createHash('sha256').update(canonicalPath(path)).digest('hex').slice(0, 16)
}

function isSameDirectory(left: string | null | undefined, right: string): boolean {
  return left !== null && left !== undefined && canonicalPath(left) === canonicalPath(right)
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}
