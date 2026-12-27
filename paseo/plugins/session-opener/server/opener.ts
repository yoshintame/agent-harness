import { uniq } from 'es-toolkit'
import { match } from 'ts-pattern'

import {
  type DirectoryRecovery,
  type ImportResult,
  MatchKind,
  type OpenerRow,
  type PlacementChoice,
  type Placements,
  Provider,
  RecoveryKind,
  type SearchResult,
  type UnarchivePlan,
  type UnarchiveResult,
} from '../shared/contracts'
import { type ArchivedWorkspace, type DaemonConnection, DaemonUnreachableError, ImportTimeoutError, type PaseoWorktreeRestore } from './daemon-import'
import { type AppliedRecovery, type DirectoryPort, PaseoBranchRestore, type RecoveryHints } from './directory-recovery'
import { mapConcurrently } from './map-concurrently'
import type { PaseoDirectory, PaseoPort } from './paseo-directory'
import { matchKindOf, toOpenerRow } from './rows'
import type { SessionKey } from './session-index'
import {
  type AgentEntry,
  agentHoldingSession,
  buildTargets,
  cwdForProject,
  directoriesOf,
  type ImportPlacement,
  importProblemOf,
  PlacementKind,
  placementsOf,
  planImport,
  projectRelationOf,
  type ProviderSession,
  parseIdentifier,
  rankProjects,
  recentTargets,
  selectTargets,
  type Target,
  type WorkspaceEntry,
} from './session-target'

const ROW_LIMIT = 80
const MIN_IMPORT_TIMEOUT_MS = 1000
const STATS_AT_ONCE = 16

export interface SessionSource {
  sessions(request: { fresh: boolean }): Promise<ProviderSession[]>
  find(key: SessionKey): Promise<ProviderSession | null>
}

export type ConnectDaemon = <T>(use: (connection: DaemonConnection) => Promise<T>) => Promise<T>

export interface SessionOpenerOptions {
  sessions: SessionSource
  connectDaemon: ConnectDaemon
  directories: DirectoryPort
  directoryMaxAgeMs: number
  importDeadlineMs: number
  now: () => number
}

export interface SearchRequest {
  query: string
  port: PaseoPort
}

export interface SessionRequest extends SessionKey {
  port: PaseoPort
}

export interface ImportRequest extends SessionRequest {
  placement: PlacementChoice
}

export interface UnarchiveRequest {
  agentId: string
  port: PaseoPort
}

export class SessionOpener {
  private directory: { loadedAt: number; value: Promise<PaseoDirectory> } | null = null

  public constructor(private readonly options: SessionOpenerOptions) {}

  public async search({ query, port }: SearchRequest): Promise<SearchResult> {
    const [directory, sessions] = await Promise.all([this.cachedDirectory(port), this.options.sessions.sessions({ fresh: false })])
    const targets = buildTargets({ ...directory, sessions })
    const identifier = parseIdentifier(query)

    if (identifier === null) {
      const recent = recentTargets({ targets, limit: ROW_LIMIT })
      return { rows: await this.rowsOf(recent.map((target) => ({ target, matchedBy: MatchKind.Recent }))), total: recent.length, idAndNameMatched: false, sessionCount: sessions.length }
    }

    const hits = selectTargets({ identifier, targets }).map(({ tier, target }) => ({ target, matchedBy: matchKindOf(tier) }))
    const matchedBy = new Set(hits.map((hit) => hit.matchedBy))

    return {
      rows: await this.rowsOf(hits.slice(0, ROW_LIMIT)),
      total: hits.length,
      idAndNameMatched: [MatchKind.Id, MatchKind.Name].every((kind) => matchedBy.has(kind)),
      sessionCount: sessions.length,
    }
  }

  public async placements({ provider, sessionId, port }: SessionRequest): Promise<Placements> {
    const session = await this.requireSession({ provider, sessionId })
    const directory = await this.freshDirectory(port)
    const { agents, workspaces, projects } = directory
    const { projects: ranked, suggested } = rankProjects({ session, projects })
    const hints = sessionHintsOf(directory)
    const directories = await Promise.all(session.cwds.map(async ({ path }) => ({ path, recovery: await this.options.directories.plan({ path, hints }) })))

    return {
      session: { provider: session.provider, sessionId: session.sessionId, title: session.title, directories },
      workspaces: placementsOf({ session, workspaces })
        .toSorted((left, right) => (right.workspace.updatedAt ?? '').localeCompare(left.workspace.updatedAt ?? ''))
        .map(({ workspace, cwd }) => ({ id: workspace.id, name: workspace.name, projectName: workspace.projectName, directory: cwd })),
      projects: ranked.map((project) => ({ id: project.id, name: project.name, root: project.root.path, directory: cwdForProject({ session, project }), relation: projectRelationOf({ session, project }) })),
      suggestedProjectId: suggested?.id ?? null,
      problem: importProblemOf({ session, agents }),
    }
  }

  public async import({ provider, sessionId, placement, port }: ImportRequest): Promise<ImportResult> {
    const startedAt = this.options.now()
    const deadline = startedAt + this.options.importDeadlineMs
    const session = await this.requireSession({ provider, sessionId })
    const directory = await this.freshDirectory(port)
    const problem = importProblemOf({ session, agents: directory.agents })
    if (problem !== null) throw new Error(problem)

    const planned = planImport({ session, choice: placement, workspaces: directory.workspaces, projects: directory.projects })
    const recovery = await this.options.directories.plan({ path: planned.cwd, hints: sessionHintsOf(directory) })
    const timeoutLeft = () => Math.max(MIN_IMPORT_TIMEOUT_MS, deadline - this.options.now())

    try {
      await this.options.directories.apply({ path: planned.cwd, recovery })
      return await this.options.connectDaemon((daemon) => importInto({ session, placement: planned, recovery, port, daemon, timeoutLeft, startedAt }))
    } finally {
      this.directory = null
    }
  }

  public async unarchivePlan({ agentId, port }: UnarchiveRequest): Promise<UnarchivePlan> {
    const { agent, directory, recovery } = await this.agentRecoveryOf({ agentId, port })

    return { agentId, directory, workspaceArchived: agent.workspaceArchived, recovery }
  }

  public async unarchive({ agentId, port }: UnarchiveRequest): Promise<UnarchiveResult> {
    const { agent, directory, recovery, hints } = await this.agentRecoveryOf({ agentId, port })
    if (!agent.archived && !agent.workspaceArchived) return { agentId, unarchived: false, restoredWorkspace: false, recovered: RecoveryKind.Present, paseoRestoreError: null }

    try {
      const restored = await this.restoreDirectory({ agent, path: directory, recovery, hints })
      if (await port.isAgentArchived(agentId)) await port.reloadAgent(agentId)
      return { agentId, unarchived: true, restoredWorkspace: agent.workspaceArchived, ...restored }
    } finally {
      this.directory = null
    }
  }

  private async restoreDirectory({ agent, path, recovery, hints }: RestoreDirectoryInput): Promise<RestoredDirectory> {
    const applied = await this.options.directories.apply({ path, recovery })
    const workspaceId = agent.workspaceArchived ? agent.workspaceId : null
    if (workspaceId === null) return { recovered: recovery.kind, paseoRestoreError: null }

    const refused = await this.restoreWorkspace(workspaceId)
    const afterRefusal = refused === null ? ArchiveState.Unarchived : await this.archiveStateAfter({ workspaceId, error: refused })
    if (afterRefusal !== ArchiveState.Archived) {
      return match(afterRefusal)
        .with(ArchiveState.Unarchived, () => ({ recovered: recovery.kind, paseoRestoreError: null }))
        .with(ArchiveState.Unknown, () => {
          throw keptAfter({ error: refused, path })
        })
        .exhaustive()
    }

    await undoQuietly({ applied, path })
    if (recovery.kind !== RecoveryKind.PaseoWorktree || hints === null) throw refused

    const reason = messageOf(refused)
    const fallback = await this.options.directories.plan({ path, hints })
    const recreated = await this.options.directories.apply({ path, recovery: fallback }).catch((error: unknown) => {
      throw new Error(`Paseo could not restore the worktree (${reason}), and recreating ${path} failed too: ${messageOf(error)}`, { cause: error })
    })
    const failed = await this.restoreWorkspace(workspaceId)
    const afterFailure = failed === null ? ArchiveState.Unarchived : await this.archiveStateAfter({ workspaceId, error: failed })

    return match(afterFailure)
      .with(ArchiveState.Unarchived, () => {
        console.log(`Paseo could not restore the worktree of workspace ${workspaceId} (${reason}); recreated ${path} as ${fallback.kind} instead`)
        return { recovered: fallback.kind, paseoRestoreError: reason }
      })
      .with(ArchiveState.Unknown, () => {
        throw keptAfter({ error: secondRestoreErrorOf({ reason, path, error: failed }), path })
      })
      .with(ArchiveState.Archived, async () => {
        await undoQuietly({ applied: recreated, path })
        throw secondRestoreErrorOf({ reason, path, error: failed })
      })
      .exhaustive()
  }

  private restoreWorkspace(workspaceId: string): Promise<unknown> {
    return this.options.connectDaemon((daemon) => daemon.restoreWorkspace(workspaceId)).then(
      () => null,
      (error: unknown) => error ?? new Error(`restoring workspace ${workspaceId} failed`),
    )
  }

  private async archiveStateAfter({ workspaceId, error }: ArchiveStateAfterInput): Promise<ArchiveState> {
    if (error instanceof DaemonUnreachableError) return ArchiveState.Archived

    return this.options.connectDaemon((daemon) => daemon.isWorkspaceArchived(workspaceId)).then(
      (archived) => (archived ? ArchiveState.Archived : ArchiveState.Unarchived),
      (checkError: unknown) => {
        console.error(`checking whether workspace ${workspaceId} is still archived failed`, checkError)
        return ArchiveState.Unknown
      },
    )
  }

  private async agentRecoveryOf({ agentId, port }: UnarchiveRequest): Promise<AgentRecovery> {
    const directory = await this.freshDirectory(port)
    const agent = directory.agents.find(({ id }) => id === agentId)
    if (agent === undefined) throw new Error(`no Paseo agent ${agentId}`)

    const workspace = directory.workspaces.find(({ id }) => id === agent.workspaceId) ?? null
    const path = workspace?.directory?.path ?? agent.cwd
    if (await this.options.directories.exists(path)) return { agent, directory: path, recovery: { kind: RecoveryKind.Present }, hints: null }

    const archivedId = workspace === null ? agent.workspaceId : null
    const archived = archivedId === null ? null : await this.options.connectDaemon(async (daemon) => ({ record: await daemon.archivedWorkspace(archivedId), restore: await daemon.worktreeRestoreOf(archivedId) }))
    const hints = agentHintsOf({ agent, workspace, archived: archived?.record ?? null, directory })
    const byPaseo = archived === null || archived.restore === null ? null : await this.paseoRecoveryOf({ restore: archived.restore, hints })

    return { agent, directory: path, recovery: byPaseo ?? (await this.options.directories.plan({ path, hints })), hints }
  }

  private async paseoRecoveryOf({ restore: { branch }, hints }: PaseoRecoveryInput): Promise<DirectoryRecovery | null> {
    const {
      worktreeRoot,
      branchRepos: [sourceRepo],
    } = hints
    if (worktreeRoot !== null && (await this.options.directories.exists(worktreeRoot))) return null
    if (branch === null) return { kind: RecoveryKind.PaseoWorktree, branch, originUnreachable: false }
    if (sourceRepo === undefined) return null

    return match<PaseoBranchRestore, DirectoryRecovery | null>(await this.options.directories.paseoBranchRestoreOf({ repo: sourceRepo, branch }))
      .with(PaseoBranchRestore.Restorable, () => ({ kind: RecoveryKind.PaseoWorktree, branch, originUnreachable: false }))
      .with(PaseoBranchRestore.OriginUnreachable, () => ({ kind: RecoveryKind.PaseoWorktree, branch, originUnreachable: true }))
      .with(PaseoBranchRestore.Refused, () => null)
      .exhaustive()
  }

  private rowsOf(candidates: RowCandidate[]): Promise<OpenerRow[]> {
    return mapConcurrently({
      items: candidates,
      limit: STATS_AT_ONCE,
      map: async ({ target, matchedBy }) => {
        const directories = directoriesOf(target)
        const present = await Promise.all(directories.map((path) => this.options.directories.exists(path)))
        return toOpenerRow({ target, matchedBy, directoryMissing: directories.length > 0 && !present.includes(true) })
      },
    })
  }

  private cachedDirectory(port: PaseoPort): Promise<PaseoDirectory> {
    const now = this.options.now()
    if (this.directory !== null && now - this.directory.loadedAt <= this.options.directoryMaxAgeMs) return this.directory.value

    return this.freshDirectory(port)
  }

  private freshDirectory(port: PaseoPort): Promise<PaseoDirectory> {
    const value = port.loadDirectory()
    const entry = { loadedAt: this.options.now(), value }
    this.directory = entry
    value.catch(() => {
      if (this.directory === entry) this.directory = null
    })

    return value
  }

  private async requireSession(key: SessionKey): Promise<ProviderSession> {
    const session = await this.options.sessions.find(key)
    if (session === null) throw new Error(`no ${key.provider} session ${key.sessionId} on disk`)

    return session
  }
}

enum ArchiveState {
  Archived = 'archived',
  Unarchived = 'unarchived',
  Unknown = 'unknown',
}

interface ArchiveStateAfterInput {
  workspaceId: string
  error: unknown
}

interface AppliedAtInput {
  applied: AppliedRecovery
  path: string
}

async function undoQuietly({ applied, path }: AppliedAtInput): Promise<void> {
  await applied.undo().catch((undoError: unknown) => console.error(`removing the recreated ${path} failed`, undoError))
}

interface KeptAfterInput {
  error: unknown
  path: string
}

function keptAfter({ error, path }: KeptAfterInput): Error {
  return new Error(`${messageOf(error)}; ${path} was kept because Paseo may have restored the workspace on it`, { cause: error })
}

interface SecondRestoreErrorInput {
  reason: string
  path: string
  error: unknown
}

function secondRestoreErrorOf({ reason, path, error }: SecondRestoreErrorInput): Error {
  return new Error(`Paseo could not restore the worktree (${reason}), and restoring the workspace on the recreated ${path} failed too: ${messageOf(error)}`, { cause: error })
}

interface AgentRecovery {
  agent: AgentEntry
  directory: string
  recovery: DirectoryRecovery
  hints: RecoveryHints | null
}

interface RestoreDirectoryInput {
  agent: AgentEntry
  path: string
  recovery: DirectoryRecovery
  hints: RecoveryHints | null
}

type RestoredDirectory = Pick<UnarchiveResult, 'recovered' | 'paseoRestoreError'>

interface PaseoRecoveryInput {
  restore: PaseoWorktreeRestore
  hints: RecoveryHints
}

interface AgentHintsInput {
  agent: AgentEntry
  workspace: WorkspaceEntry | null
  archived: ArchivedWorkspace | null
  directory: PaseoDirectory
}

function agentHintsOf({ agent, workspace, archived, directory }: AgentHintsInput): RecoveryHints {
  const projectRoot = directory.projects.find(({ id }) => id === (workspace?.projectId ?? archived?.projectId ?? null))?.root.path ?? null
  const branchRepos = [workspace?.mainRepoRoot ?? agent.mainRepoRoot, projectRoot].filter((repo) => repo !== null)

  return {
    branch: workspace?.branch ?? archived?.branch ?? agent.branch,
    worktreeRoot: workspace?.worktreeRoot ?? agent.worktreeRoot,
    branchRepos,
    registrationRepos: sessionHintsOf(directory).registrationRepos,
  }
}

function sessionHintsOf({ workspaces, projects }: PaseoDirectory): RecoveryHints {
  const repos = [...projects.map(({ root }) => root.path), ...workspaces.flatMap(({ mainRepoRoot }) => (mainRepoRoot === null ? [] : [mainRepoRoot]))]

  return { branch: null, worktreeRoot: null, branchRepos: [], registrationRepos: uniq(repos) }
}

interface RowCandidate {
  target: Target
  matchedBy: MatchKind
}

interface ImportIntoInput {
  session: ProviderSession
  placement: ImportPlacement
  recovery: DirectoryRecovery
  port: PaseoPort
  daemon: DaemonConnection
  timeoutLeft: () => number
  startedAt: number
}

async function importInto({ session, placement, recovery, port, daemon, timeoutLeft, startedAt }: ImportIntoInput): Promise<ImportResult> {
  const { workspaceId, createdWorkspace } = await match(placement)
    .with({ kind: PlacementKind.Existing }, async ({ workspace }) => ({ workspaceId: workspace.id, createdWorkspace: false }))
    .with({ kind: PlacementKind.Create }, async ({ project, cwd }) => ({ workspaceId: await port.createWorkspace({ projectId: project.id, cwd }), createdWorkspace: true }))
    .exhaustive()

  try {
    const agent = await daemon.importSession({ provider: session.provider, sessionId: session.sessionId, cwd: placement.cwd, workspaceId, timeoutMs: timeoutLeft() })
    const restoredAgent = await settleImportedAgent({ session, agent, daemon, startedAt })
    return { agentId: agent.id, workspaceId, createdWorkspace, restoredAgent, recovered: recovery.kind }
  } catch (error) {
    const holder = await port
      .loadDirectory()
      .then(({ agents }) => agentHoldingSession({ session, agents }))
      .catch(() => null)
    if (holder !== null) {
      const restoredAgent = await settleImportedAgent({ session, agent: holder, daemon, startedAt })
      if (!restoredAgent && session.provider === Provider.Codex) await daemon.setCodexImportMode(holder.id)
      return { agentId: holder.id, workspaceId: holder.workspaceId ?? workspaceId, createdWorkspace, restoredAgent, recovered: recovery.kind }
    }
    if (!createdWorkspace) throw error
    if (error instanceof ImportTimeoutError) throw new Error(`${error.message}; workspace ${workspaceId} was kept because the import may still finish there`, { cause: error })

    await port.archiveWorkspace(workspaceId).catch((archiveError: unknown) => console.error(`archiving workspace ${workspaceId} after a failed import failed`, archiveError))
    throw error
  }
}

interface SettleImportedAgentInput {
  session: ProviderSession
  agent: Pick<AgentEntry, 'id' | 'title' | 'createdAt'>
  daemon: DaemonConnection
  startedAt: number
}

async function settleImportedAgent({ session, agent, daemon, startedAt }: SettleImportedAgentInput): Promise<boolean> {
  const restoredAgent = agent.createdAt !== null && Date.parse(agent.createdAt) < startedAt
  if (!restoredAgent && session.title !== null && agent.title !== session.title) {
    const title = session.title
    await daemon.renameAgent({ agentId: agent.id, title }).catch((error: unknown) => console.error(`naming imported agent ${agent.id} "${title}" failed`, error))
  }

  return restoredAgent
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
