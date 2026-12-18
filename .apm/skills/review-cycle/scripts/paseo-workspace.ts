import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

import type { PaseoAgentHandle, PaseoApi, PaseoWorkspace, PaseoWorkspaceAgentCreateOptions } from '@getpaseo/client@0.21.1'

import { type ReviewSlot, tryLockFile } from './review-slot.ts'
import { ExitCode, ReviewerExit } from './reviewer-exit.ts'

const WORKSPACE_PAGE_LIMIT = 200
const AGENT_PAGE_LIMIT = 200
const LOCK_POLL_MS = 200
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const

export class PlacementTimeUp extends ReviewerExit {
  public constructor(message: string) {
    super(ExitCode.ReviewFailed, message)
  }
}

export interface WorkspaceSession {
  api: {
    agents: Pick<PaseoApi['agents'], 'list'>
    workspaces: Pick<PaseoApi['workspaces'], 'list' | 'ref' | 'create' | 'archive'>
    projects: Pick<PaseoApi['projects'], 'list'>
  }
}

export interface AgentPlacement {
  createAgent: (options: PaseoWorkspaceAgentCreateOptions) => Promise<PaseoAgentHandle>
  signal: AbortSignal
}

export interface WithPaseoWorkspaceInput {
  session: WorkspaceSession
  worktree: string
  projectId: string | null
  ownWorkspaceId: string | null
  callerAgentId: string | null
  lockDir: string
  deadline: number
  purpose: string
  timeUpMessage: string
}

interface PlacedWorkspace {
  workspace: PaseoWorkspace
  created: boolean
}

interface HeldPlacement extends PlacedWorkspace {
  lock: ReviewSlot | null
}

export async function withPaseoWorkspace<T>(input: WithPaseoWorkspaceInput, use: (placement: AgentPlacement) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const stops = STOP_SIGNALS.map((signal) => ({
    signal,
    stop: () => controller.abort(new ReviewerExit(ExitCode.ReviewFailed, `${input.purpose} interrupted by ${signal}`)),
  }))
  for (const { signal, stop } of stops) process.once(signal, stop)
  const state: { placing: Promise<HeldPlacement> | null } = { placing: null }

  const createAgent = async (options: PaseoWorkspaceAgentCreateOptions) => {
    state.placing ??= placeUnderLock({ ...input, signal: controller.signal })
    const placed = await state.placing
    controller.signal.throwIfAborted()
    if (Date.now() >= input.deadline) throw new PlacementTimeUp(input.timeUpMessage)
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

interface PlaceUnderLockInput extends WithPaseoWorkspaceInput {
  signal: AbortSignal
}

async function placeUnderLock({ lockDir, deadline, signal, timeUpMessage, ...input }: PlaceUnderLockInput): Promise<HeldPlacement> {
  let lock: ReviewSlot | null = null

  try {
    const mainRoot = readMainRepoRoot(input.worktree)
    if (mainRoot === null) throw new ReviewerExit(ExitCode.ReviewFailed, `cannot determine the main checkout of the repository for ${input.worktree}`)

    lock = await acquireLock({ path: join(lockDir, `workspace-${hashPath(mainRoot)}.lock`), deadline, signal, purpose: input.purpose, timeUpMessage })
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
  purpose: string
  timeUpMessage: string
}

async function acquireLock({ path, deadline, signal, purpose, timeUpMessage }: AcquireLockInput): Promise<ReviewSlot> {
  while (true) {
    signal.throwIfAborted()
    const lock = tryLockFile(path)
    if (lock !== null) return lock
    if (Date.now() >= deadline) {
      process.stderr.write(`workspace lock ${path} not acquired before the ${purpose} deadline\n`)
      throw new PlacementTimeUp(timeUpMessage)
    }
    await Bun.sleep(LOCK_POLL_MS)
  }
}

interface FindOrCreateWorkspaceInput {
  session: WorkspaceSession
  worktree: string
  mainRoot: string
  projectId: string | null
  ownWorkspaceId: string | null
  callerAgentId: string | null
}

async function findOrCreateWorkspace({
  session,
  worktree,
  mainRoot,
  projectId: chosenProjectId,
  ownWorkspaceId,
  callerAgentId,
}: FindOrCreateWorkspaceInput): Promise<PlacedWorkspace> {
  const { projects } = await session.api.projects.list()
  const projectId = resolveProjectId({ projects, mainRoot, chosenProjectId })
  const workspaces = await listActiveWorkspaces(session.api.workspaces)
  const own = workspaces.find((workspace) => workspace.id === ownWorkspaceId) ?? null
  const existing = [own, ...workspaces].find(
    (workspace) =>
      workspace !== null && !workspace.archivingAt && workspace.projectId === projectId && isSameDirectory(workspace.workspaceDirectory, worktree),
  )
  if (existing) return { workspace: existing, created: false }

  const handle = await session.api.workspaces.create({
    source: { kind: 'directory', path: worktree, projectId },
    background: true,
    ...(callerAgentId ? { callerAgentId } : {}),
  })
  const workspace = handle.current()
  if (workspace === null) throw new Error(`Paseo daemon returned no created workspace for ${worktree}`)
  if (workspaces.some(({ id }) => id === workspace.id)) return { workspace, created: false }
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
  projects: Array<{ projectId: string; projectRootPath: string }>
  mainRoot: string
  chosenProjectId: string | null
}

function resolveProjectId({ projects, mainRoot, chosenProjectId }: ResolveProjectIdInput): string {
  if (chosenProjectId !== null) {
    if (projects.some((project) => project.projectId === chosenProjectId)) return chosenProjectId
    throw new ReviewerExit(ExitCode.SetupError, `Paseo project ${chosenProjectId} given by --project does not exist`)
  }

  const matching = projects.filter((project) => isSameDirectory(project.projectRootPath, mainRoot))
  const [only, ...others] = matching
  if (only !== undefined && others.length === 0) return only.projectId
  if (only === undefined) {
    throw new ReviewerExit(
      ExitCode.SetupError,
      `no Paseo project has the main checkout ${mainRoot} as its root; add the repository as a project in Paseo or pass --project <id>, no project is created automatically`,
    )
  }
  throw new ReviewerExit(
    ExitCode.SetupError,
    `several Paseo projects have the main checkout ${mainRoot} as their root (${matching.map((project) => project.projectId).join(', ')}); pass --project <id>`,
  )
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
