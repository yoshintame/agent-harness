import { match } from 'ts-pattern'

import { type ImportResult, MatchKind, type PlacementChoice, type Placements, type SearchResult } from '../shared/contracts'
import { type DaemonConnection, ImportTimeoutError } from './daemon-import'
import type { PaseoDirectory, PaseoPort } from './paseo-directory'
import { matchKindOf, toOpenerRow } from './rows'
import type { SessionKey } from './session-index'
import {
  agentHoldingSession,
  buildTargets,
  type ImportPlacement,
  importProblemOf,
  PlacementKind,
  placementsOf,
  planImport,
  type ProviderSession,
  parseIdentifier,
  rankProjects,
  recentTargets,
  selectTargets,
} from './session-target'

const ROW_LIMIT = 80
const MIN_IMPORT_TIMEOUT_MS = 1000

export interface SessionSource {
  sessions(request: { fresh: boolean }): Promise<ProviderSession[]>
  find(key: SessionKey): Promise<ProviderSession | null>
}

export type ConnectDaemon = <T>(use: (connection: DaemonConnection) => Promise<T>) => Promise<T>

export interface SessionOpenerOptions {
  sessions: SessionSource
  connectDaemon: ConnectDaemon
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
      return { rows: recent.map((target) => toOpenerRow(target, MatchKind.Recent)), total: recent.length, idAndNameMatched: false, sessionCount: sessions.length }
    }

    const hits = selectTargets({ identifier, targets }).map(({ tier, target }) => ({ target, matchedBy: matchKindOf(tier) }))
    const matchedBy = new Set(hits.map((hit) => hit.matchedBy))

    return {
      rows: hits.slice(0, ROW_LIMIT).map((hit) => toOpenerRow(hit.target, hit.matchedBy)),
      total: hits.length,
      idAndNameMatched: [MatchKind.Id, MatchKind.Name].every((kind) => matchedBy.has(kind)),
      sessionCount: sessions.length,
    }
  }

  public async placements({ provider, sessionId, port }: SessionRequest): Promise<Placements> {
    const session = await this.requireSession({ provider, sessionId })
    const { agents, workspaces, projects } = await this.freshDirectory(port)
    const { projects: ranked, suggested } = rankProjects({ session, projects })

    return {
      session: { provider: session.provider, sessionId: session.sessionId, title: session.title, directories: session.cwds.map(({ path }) => path) },
      workspaces: placementsOf({ session, workspaces })
        .toSorted((left, right) => (right.workspace.updatedAt ?? '').localeCompare(left.workspace.updatedAt ?? ''))
        .map(({ workspace, cwd }) => ({ id: workspace.id, name: workspace.name, projectName: workspace.projectName, directory: cwd })),
      projects: ranked.map(({ id, name, root }) => ({ id, name, root: root.path })),
      suggestedProjectId: suggested?.id ?? null,
      problem: importProblemOf({ session, agents }),
    }
  }

  public async import({ provider, sessionId, placement, port }: ImportRequest): Promise<ImportResult> {
    const deadline = this.options.now() + this.options.importDeadlineMs
    const session = await this.requireSession({ provider, sessionId })
    const { agents, workspaces, projects } = await this.freshDirectory(port)
    const problem = importProblemOf({ session, agents })
    if (problem !== null) throw new Error(problem)

    const planned = planImport({ session, choice: placement, workspaces, projects })
    const timeoutLeft = () => Math.max(MIN_IMPORT_TIMEOUT_MS, deadline - this.options.now())

    try {
      return await this.options.connectDaemon((daemon) => importInto({ session, placement: planned, port, daemon, timeoutLeft }))
    } finally {
      this.directory = null
    }
  }

  public async unarchive({ agentId, port }: UnarchiveRequest): Promise<{ agentId: string; unarchived: boolean }> {
    const archived = await port.isAgentArchived(agentId)
    if (archived === null) throw new Error(`no Paseo agent ${agentId}`)
    if (!archived) return { agentId, unarchived: false }

    await port.reloadAgent(agentId)
    this.directory = null

    return { agentId, unarchived: true }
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

interface ImportIntoInput {
  session: ProviderSession
  placement: ImportPlacement
  port: PaseoPort
  daemon: DaemonConnection
  timeoutLeft: () => number
}

async function importInto({ session, placement, port, daemon, timeoutLeft }: ImportIntoInput): Promise<ImportResult> {
  const { workspaceId, createdWorkspace } = await match(placement)
    .with({ kind: PlacementKind.Existing }, async ({ workspace }) => ({ workspaceId: workspace.id, createdWorkspace: false }))
    .with({ kind: PlacementKind.Create }, async ({ project, cwd }) => ({ workspaceId: await port.createWorkspace({ projectId: project.id, cwd }), createdWorkspace: true }))
    .exhaustive()

  try {
    const agentId = await daemon.importSession({ provider: session.provider, sessionId: session.sessionId, cwd: placement.cwd, workspaceId, timeoutMs: timeoutLeft() })
    return { agentId, workspaceId, createdWorkspace }
  } catch (error) {
    const holder = await port
      .loadDirectory()
      .then(({ agents }) => agentHoldingSession({ session, agents }))
      .catch(() => null)
    if (holder !== null) return { agentId: holder.id, workspaceId: holder.workspaceId ?? workspaceId, createdWorkspace }
    if (!createdWorkspace) throw error
    if (error instanceof ImportTimeoutError) throw new Error(`${error.message}; workspace ${workspaceId} was kept because the import may still finish there`, { cause: error })

    await port.archiveWorkspace(workspaceId).catch((archiveError: unknown) => console.error(`archiving workspace ${workspaceId} after a failed import failed`, archiveError))
    throw error
  }
}
