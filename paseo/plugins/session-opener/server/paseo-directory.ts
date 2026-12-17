import type { PaseoAgent, PaseoApi, PaseoWorkspace } from '@getpaseo/client'

import { toDirectory } from './canonical-path'
import type { AgentEntry, ProjectEntry, WorkspaceEntry } from './session-target'

const PAGE_LIMIT = 200

export interface PaseoDirectory {
  agents: AgentEntry[]
  workspaces: WorkspaceEntry[]
  projects: ProjectEntry[]
}

export interface CreateWorkspaceRequest {
  projectId: string
  cwd: string
}

export interface PaseoPort {
  loadDirectory(): Promise<PaseoDirectory>
  createWorkspace(request: CreateWorkspaceRequest): Promise<string>
  archiveWorkspace(workspaceId: string): Promise<void>
  isAgentArchived(agentId: string): Promise<boolean | null>
  reloadAgent(agentId: string): Promise<void>
}

export function paseoPortOf(paseo: PaseoApi): PaseoPort {
  return {
    loadDirectory: () => loadPaseoDirectory(paseo),
    createWorkspace: async ({ projectId, cwd }) => {
      const handle = await paseo.workspaces.create({ source: { kind: 'directory', path: cwd, projectId } })
      return handle.id
    },
    archiveWorkspace: async (workspaceId) => {
      const result = await paseo.workspaces.archive(workspaceId)
      if (result.error) throw new Error(`archiving workspace ${workspaceId} failed: ${result.error}`)
    },
    isAgentArchived: async (agentId) => {
      const found = await paseo.agents.ref(agentId).refresh()
      return found === null ? null : Boolean(found.agent.archivedAt)
    },
    reloadAgent: async (agentId) => {
      await paseo.agents.ref(agentId).reload()
    },
  }
}

async function loadPaseoDirectory(paseo: PaseoApi): Promise<PaseoDirectory> {
  const [agentEntries, workspaceEntries, { projects }] = await Promise.all([
    collectPages((cursor) => paseo.agents.list({ includeBackground: true, filter: { includeArchived: true, includeBackground: true }, page: pageAfter(cursor) })),
    collectPages((cursor) => paseo.workspaces.list({ includeBackground: true, page: pageAfter(cursor) })),
    paseo.projects.list(),
  ])
  const workspaces = workspaceEntries.filter(({ archivingAt }) => !archivingAt).map(toWorkspaceEntry)
  const backgroundById = new Map(workspaces.map(({ id, background }) => [id, background]))

  return {
    agents: agentEntries.map((entry) => toAgentEntry({ ...entry, hidden: entry.agent.workspaceId ? (backgroundById.get(entry.agent.workspaceId) ?? false) : false })),
    workspaces,
    projects: projects.map(({ projectId, projectDisplayName, projectRootPath }) => ({ id: projectId, name: projectDisplayName, root: toDirectory(projectRootPath) })),
  }
}

interface Page<T> {
  entries: T[]
  pageInfo: { hasMore: boolean; nextCursor?: string | null }
}

async function collectPages<T>(fetchPage: (cursor: string | undefined) => Promise<Page<T>>): Promise<T[]> {
  const entries: T[] = []
  let cursor: string | undefined

  do {
    const page = await fetchPage(cursor)
    entries.push(...page.entries)
    cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined
  } while (cursor !== undefined)

  return entries
}

function pageAfter(cursor: string | undefined): { limit: number; cursor?: string } {
  return { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) }
}

type AgentListEntry = Awaited<ReturnType<PaseoApi['agents']['list']>>['entries'][number]

interface ToAgentEntryInput extends AgentListEntry {
  hidden: boolean
}

function toAgentEntry({ agent, project, hidden }: ToAgentEntryInput): AgentEntry {
  return {
    id: agent.id,
    title: agent.title ?? null,
    provider: agent.provider,
    cwd: agent.cwd,
    sessionId: sessionIdOf(agent),
    archived: Boolean(agent.archivedAt),
    hidden,
    workspaceId: agent.workspaceId ?? null,
    workspaceName: project?.workspaceName ?? null,
    branch: project?.checkout.currentBranch ?? null,
    projectName: project?.projectName ?? null,
    updatedAt: agent.updatedAt ?? null,
  }
}

function sessionIdOf(agent: PaseoAgent): string | null {
  return agent.persistence?.sessionId ?? agent.runtimeInfo?.sessionId ?? null
}

function toWorkspaceEntry(workspace: PaseoWorkspace): WorkspaceEntry {
  return {
    id: workspace.id,
    name: workspace.name,
    directory: workspace.workspaceDirectory ? toDirectory(workspace.workspaceDirectory) : null,
    background: workspace.background ?? false,
    projectId: workspace.projectId,
    projectName: workspace.projectDisplayName,
    branch: workspace.project?.checkout.currentBranch ?? null,
    updatedAt: workspace.activityAt ?? workspace.createdAt ?? null,
  }
}
