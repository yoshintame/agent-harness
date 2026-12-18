import type { WorkspaceSession } from '../../.apm/skills/review-cycle/scripts/paseo-workspace'

export interface FakeWorkspace {
  id: string
  projectId: string
  workspaceDirectory: string
  archivingAt?: string | null
  worktreeSlug?: string
  background?: boolean
}

export interface FakePlacement {
  workspaces?: FakeWorkspace[]
  projects?: Array<{ projectId: string; projectRootPath: string }>
  createdWorktreeSlug?: string
  agentErrors?: Array<Error | null>
  failingProviders?: string[]
  agentListError?: Error
  agentListDelayMs?: number
  onWorkspaceCreate?: () => void | Promise<void>
  createReturnsExisting?: string
}

interface FakeAgent {
  id: string
  workspaceId: string
  background: boolean
  archivedAt: string | null
}

interface AgentListCall {
  includeBackground?: boolean
  filter?: { includeArchived?: boolean; includeBackground?: boolean }
  page: { limit: number; cursor?: string }
}

interface WorkspaceCreateCall {
  source: { kind: string; path: string; projectId?: string }
  background?: boolean
  callerAgentId?: string
}

export function workspaceAt(dir: string, id = 'wks_existing', projectId = 'prj_main'): FakeWorkspace {
  return { id, projectId, workspaceDirectory: dir, archivingAt: null }
}

export function fakeWorkspaces(placement: FakePlacement = {}) {
  const workspaces = [...(placement.workspaces ?? [])]
  const placedIn: string[] = []
  const agentCreates: unknown[] = []
  const workspaceCreates: WorkspaceCreateCall[] = []
  const workspaceListCalls: Array<{ includeBackground?: boolean }> = []
  const archivedWorkspaces: string[] = []
  const agentErrors = [...(placement.agentErrors ?? [])]
  const agents: FakeAgent[] = []
  const startAgent = (agent: FakeAgent) => void agents.push(agent)
  const session = {
    api: {
      agents: {
        list: async ({ includeBackground, filter, page }: AgentListCall) => {
          if (placement.agentListError !== undefined) throw placement.agentListError
          await Bun.sleep(placement.agentListDelayMs ?? 0)
          const visible = agents.filter(
            (agent) => (filter?.includeArchived || agent.archivedAt === null) && (includeBackground || filter?.includeBackground || !agent.background),
          )
          const offset = Number(page.cursor ?? 0)
          const next = offset + page.limit

          return {
            entries: visible.slice(offset, next).map((agent) => ({ agent })),
            pageInfo: { hasMore: next < visible.length, nextCursor: next < visible.length ? String(next) : null },
          }
        },
      },
      workspaces: {
        list: async ({ includeBackground, page }: { includeBackground?: boolean; page: { limit: number; cursor?: string } }) => {
          workspaceListCalls.push({ includeBackground })
          const visible = workspaces.filter((workspace) => includeBackground || !workspace.background)
          const offset = Number(page.cursor ?? 0)
          const next = offset + page.limit

          return {
            entries: visible.slice(offset, next),
            pageInfo: { hasMore: next < visible.length, nextCursor: next < visible.length ? String(next) : null },
          }
        },
        ref: (workspace: FakeWorkspace) => ({
          agents: {
            create: async (options: { config: { provider: string } }) => {
              const { config } = options
              placedIn.push(workspace.id)
              agentCreates.push(options)
              const error = agentErrors.shift() ?? null
              if (error !== null) throw error
              if (placement.failingProviders?.includes(config.provider)) throw new Error(`${config.provider} не запустился`)
              const id = `agent-${placedIn.length}`
              startAgent({ id, workspaceId: workspace.id, background: true, archivedAt: null })

              return { id, workspaceId: workspace.id, cwd: workspace.workspaceDirectory, status: 'running' }
            },
          },
        }),
        create: async (options: WorkspaceCreateCall) => {
          workspaceCreates.push(options)
          await placement.onWorkspaceCreate?.()
          await Bun.sleep(20)
          const existing = workspaces.find(({ id }) => id === placement.createReturnsExisting)
          if (existing) return { current: () => existing }
          const workspace: FakeWorkspace = {
            id: `wks_created_${workspaceCreates.length}`,
            projectId: options.source.projectId ?? 'prj_of_worktree',
            workspaceDirectory: options.source.path,
            archivingAt: null,
            background: options.background === true,
            ...(placement.createdWorktreeSlug === undefined ? {} : { worktreeSlug: placement.createdWorktreeSlug }),
          }
          workspaces.push(workspace)

          return { current: () => workspace }
        },
        archive: async (workspaceId: string) => {
          archivedWorkspaces.push(workspaceId)
          workspaces.splice(
            workspaces.findIndex((workspace) => workspace.id === workspaceId),
            1,
          )
          return { error: null }
        },
      },
      projects: {
        list: async () => ({ projects: placement.projects ?? [] }),
      },
    },
  } as unknown as WorkspaceSession

  return { session, placedIn, agentCreates, workspaceCreates, workspaceListCalls, archivedWorkspaces, startAgent }
}

export type FakeWorkspaces = ReturnType<typeof fakeWorkspaces>
