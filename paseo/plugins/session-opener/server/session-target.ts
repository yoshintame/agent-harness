import { match, P } from 'ts-pattern'

import { type PlacementChoice, PlacementChoiceKind, ProjectRelation, type Provider } from '../shared/contracts'

export enum TargetKind {
  Agent = 'agent',
  Workspace = 'workspace',
  Session = 'session',
}

export enum MatchTier {
  ExactId,
  IdPrefix,
  ExactName,
  NameContains,
  FieldsContain,
}

export enum PlacementKind {
  Existing = 'existing',
  Create = 'create',
}

export interface Directory {
  path: string
  canonical: string
}

export interface AgentEntry {
  id: string
  title: string | null
  provider: string
  cwd: string
  sessionId: string | null
  archived: boolean
  hidden: boolean
  workspaceId: string | null
  workspaceArchived: boolean
  workspaceName: string | null
  branch: string | null
  mainRepoRoot: string | null
  worktreeRoot: string | null
  projectName: string | null
  createdAt: string | null
  updatedAt: string | null
}

export interface WorkspaceEntry {
  id: string
  name: string
  directory: Directory | null
  background: boolean
  projectId: string
  projectName: string
  branch: string | null
  mainRepoRoot: string | null
  worktreeRoot: string | null
  updatedAt: string | null
}

export interface ProjectEntry {
  id: string
  name: string
  root: Directory
}

export interface ProviderSession {
  provider: Provider
  sessionId: string
  title: string | null
  updatedAt: string | null
  cwds: Directory[]
}

export type Target =
  | { kind: TargetKind.Agent; agent: AgentEntry }
  | { kind: TargetKind.Workspace; workspace: WorkspaceEntry }
  | { kind: TargetKind.Session; session: ProviderSession }

export interface Identifier {
  text: string
  idPrefix: string | null
}

export interface TieredTarget {
  tier: MatchTier
  target: Target
}

export interface ExistingPlacement {
  kind: PlacementKind.Existing
  workspace: WorkspaceEntry
  cwd: string
}

export interface CreatePlacement {
  kind: PlacementKind.Create
  project: ProjectEntry
  cwd: string
}

export type ImportPlacement = ExistingPlacement | CreatePlacement

const NAME_TIERS = [MatchTier.ExactName, MatchTier.NameContains]
const ID_LIKE = /^(wks_[0-9a-f]*|[0-9a-f][0-9a-f-]{3,})$/
const PASEO_LINK = /^paseo:\/\/h\/[^/]+\/(?:agent|workspace)\/([^/?#]+)/i
const VSCODE_SESSION_PARAM = /^vscode:\/\/.*[?&]session=([^&#]+)/i

export function parseIdentifier(raw: string): Identifier | null {
  const trimmed = raw.trim()
  const linked = trimmed.match(PASEO_LINK)?.[1] ?? trimmed.match(VSCODE_SESSION_PARAM)?.[1]
  const text = (linked === undefined ? trimmed : decodedOrRaw(linked)).trim()
  if (!text) return null
  const lowered = text.toLowerCase()

  return { text, idPrefix: ID_LIKE.test(lowered) ? lowered : null }
}

function decodedOrRaw(escaped: string): string {
  try {
    return decodeURIComponent(escaped)
  } catch {
    return escaped
  }
}

export interface SelectTargetsInput {
  identifier: Identifier
  targets: Target[]
}

export function selectTargets({ identifier, targets }: SelectTargetsInput): TieredTarget[] {
  const tiered = targets.flatMap((target) => {
    const tier = matchTierOf({ identifier, target })
    return tier === null ? [] : [{ tier, target }]
  })
  const [best, ...worse] = [...new Set(tiered.map(({ tier }) => tier))].sort((left, right) => left - right)
  if (best === undefined) return []

  const bestByName = best === MatchTier.IdPrefix ? worse.find((tier) => NAME_TIERS.includes(tier)) : undefined
  const groups = bestByName === undefined ? [best] : [bestByName, best]

  return groups.flatMap((tier) =>
    dropWorkspacesOfSoleAgent(tiered.filter((hit) => hit.tier === tier).map(({ target }) => target))
      .sort(compareTargets)
      .map((target) => ({ tier, target })),
  )
}

export interface MatchTierOfInput {
  identifier: Identifier
  target: Target
}

export function matchTierOf({ identifier, target }: MatchTierOfInput): MatchTier | null {
  const { ids, name, fields } = searchKeysOf(target)
  const { idPrefix } = identifier
  if (idPrefix !== null && ids.includes(idPrefix)) return MatchTier.ExactId
  if (idPrefix !== null && ids.some((id) => id.startsWith(idPrefix))) return MatchTier.IdPrefix

  const text = identifier.text.toLowerCase()
  const tokens = text.split(/\s+/).filter(Boolean)
  if (name === text) return MatchTier.ExactName
  if (name && tokens.every((token) => name.includes(token))) return MatchTier.NameContains
  const haystack = [name, ...fields].join('\n')
  if (tokens.every((token) => haystack.includes(token))) return MatchTier.FieldsContain

  return null
}

export interface BuildTargetsInput {
  agents: AgentEntry[]
  workspaces: WorkspaceEntry[]
  sessions: ProviderSession[]
}

export function buildTargets({ agents, workspaces, sessions }: BuildTargetsInput): Target[] {
  const imported = new Set(agents.flatMap(({ sessionId }) => (sessionId ? [sessionId.toLowerCase()] : [])))

  return [
    ...agents.map((agent): Target => ({ kind: TargetKind.Agent, agent })),
    ...workspaces.map((workspace): Target => ({ kind: TargetKind.Workspace, workspace })),
    ...sessions.filter(({ sessionId }) => !imported.has(sessionId.toLowerCase())).map((session): Target => ({ kind: TargetKind.Session, session })),
  ]
}

export interface RecentTargetsInput {
  targets: Target[]
  limit: number
}

export function recentTargets({ targets, limit }: RecentTargetsInput): Target[] {
  return targets
    .filter((target) =>
      match(target)
        .with({ kind: TargetKind.Agent }, ({ agent }) => !isArchivedAgent(agent) && !agent.hidden)
        .with({ kind: TargetKind.Workspace }, () => false)
        .with({ kind: TargetKind.Session }, () => true)
        .exhaustive(),
    )
    .sort((left, right) => (updatedAtOf(right) ?? '').localeCompare(updatedAtOf(left) ?? ''))
    .slice(0, limit)
}

export interface PlanImportInput {
  session: ProviderSession
  choice: PlacementChoice
  workspaces: WorkspaceEntry[]
  projects: ProjectEntry[]
}

export function planImport({ session, choice, workspaces, projects }: PlanImportInput): ImportPlacement {
  return match(choice)
    .with({ kind: PlacementChoiceKind.Project }, ({ projectId }): ImportPlacement => {
      const project = projects.find(({ id }) => id === projectId)
      if (!project) throw new Error(`no Paseo project ${projectId}`)
      return { kind: PlacementKind.Create, project, cwd: cwdForProject({ session, project }) }
    })
    .with({ kind: PlacementChoiceKind.Workspace }, ({ workspaceId }): ImportPlacement => {
      const chosen = workspaces.find(({ id }) => id === workspaceId)
      if (!chosen) throw new Error(`no active Paseo workspace ${workspaceId}`)
      if (chosen.background) throw new Error(`workspace ${chosen.id} is a hidden background workspace, a session is imported only into a visible one`)
      const placement = placementsOf({ session, workspaces }).find(({ workspace }) => workspace === chosen)
      if (!placement) {
        throw new Error(`workspace ${chosen.id} is on ${chosen.directory?.path ?? 'no directory'}, but the session ran in ${pathsOf(session.cwds)}: Paseo imports a session only into a workspace on its own directory`)
      }
      return placement
    })
    .exhaustive()
}

export interface SessionAgentsInput {
  session: ProviderSession
  agents: AgentEntry[]
}

export function importProblemOf({ session, agents }: SessionAgentsInput): string | null {
  return match({ holder: agentHoldingSession({ session, agents }), cwds: session.cwds.length })
    .with({ holder: P.nonNullable }, ({ holder }) => `${session.provider} session ${session.sessionId} is already in Paseo as agent ${holder.id}`)
    .with({ cwds: 0 }, () => `${session.provider} session ${session.sessionId} records no working directory, Paseo cannot import it`)
    .otherwise(() => null)
}

export function agentHoldingSession({ session, agents }: SessionAgentsInput): AgentEntry | null {
  const wanted = session.sessionId.toLowerCase()

  return agents.find(({ sessionId }) => sessionId?.toLowerCase() === wanted) ?? null
}

export interface PlacementsOfInput {
  session: ProviderSession
  workspaces: WorkspaceEntry[]
}

export function placementsOf({ session, workspaces }: PlacementsOfInput): ExistingPlacement[] {
  return workspaces.flatMap((workspace): ExistingPlacement[] => {
    const cwd = workspace.background ? undefined : session.cwds.find(({ canonical }) => canonical === workspace.directory?.canonical)
    return cwd === undefined ? [] : [{ kind: PlacementKind.Existing, workspace, cwd: cwd.path }]
  })
}

export interface RankProjectsInput {
  session: ProviderSession
  projects: ProjectEntry[]
}

export interface RankedProjects {
  projects: ProjectEntry[]
  suggested: ProjectEntry | null
}

export function rankProjects({ session, projects }: RankProjectsInput): RankedProjects {
  const ranked = projects
    .map((project) => ({ project, closeness: closenessOf({ session, project }) }))
    .sort((left, right) => right.closeness - left.closeness || left.project.name.localeCompare(right.project.name))
  const [first] = ranked

  return {
    projects: ranked.map(({ project }) => project),
    suggested: first !== undefined && first.closeness >= 0 ? first.project : null,
  }
}

export interface SessionProjectInput {
  session: ProviderSession
  project: ProjectEntry
}

export function projectRelationOf({ session, project }: SessionProjectInput): ProjectRelation {
  const closeness = closenessOf({ session, project })
  if (closeness === Number.POSITIVE_INFINITY) return ProjectRelation.Root

  return closeness >= 0 ? ProjectRelation.Ancestor : ProjectRelation.Unrelated
}

function closenessOf({ session, project }: SessionProjectInput): number {
  const root = project.root.canonical
  if (session.cwds.some(({ canonical }) => canonical === root)) return Number.POSITIVE_INFINITY

  return session.cwds.some(({ canonical }) => canonical.startsWith(`${root}/`)) ? root.length : -1
}

export function cwdForProject({ session, project }: SessionProjectInput): string {
  const root = project.root.canonical
  const inside = session.cwds.find(({ canonical }) => canonical === root) ?? session.cwds.find(({ canonical }) => canonical.startsWith(`${root}/`))

  return (inside ?? session.cwds[0])?.path ?? ''
}

export function isArchivedAgent({ archived, workspaceArchived }: AgentEntry): boolean {
  return archived || workspaceArchived
}

export function directoriesOf(target: Target): string[] {
  return match(target)
    .with({ kind: TargetKind.Agent }, ({ agent }) => [agent.cwd])
    .with({ kind: TargetKind.Workspace }, ({ workspace }) => (workspace.directory === null ? [] : [workspace.directory.path]))
    .with({ kind: TargetKind.Session }, ({ session }) => session.cwds.map(({ path }) => path))
    .exhaustive()
}

export function pathsOf(directories: Directory[]): string {
  return directories.map(({ path }) => path).join(', ')
}

interface SearchKeys {
  ids: string[]
  name: string
  fields: string[]
}

function searchKeysOf(target: Target): SearchKeys {
  const keys = match(target)
    .with({ kind: TargetKind.Agent }, ({ agent }) => ({
      ids: [agent.id, agent.sessionId],
      name: agent.title,
      fields: [agent.cwd, agent.workspaceName, agent.branch, agent.projectName],
    }))
    .with({ kind: TargetKind.Workspace }, ({ workspace }) => ({
      ids: [workspace.id],
      name: workspace.name,
      fields: [workspace.directory?.path, workspace.branch, workspace.projectName],
    }))
    .with({ kind: TargetKind.Session }, ({ session }) => ({
      ids: [session.sessionId],
      name: session.title,
      fields: session.cwds.map(({ path }) => path),
    }))
    .exhaustive()

  return {
    ids: keys.ids.flatMap((id) => (id ? [id.toLowerCase()] : [])),
    name: keys.name?.toLowerCase() ?? '',
    fields: keys.fields.flatMap((field) => (field ? [field.toLowerCase()] : [])),
  }
}

function dropWorkspacesOfSoleAgent(targets: Target[]): Target[] {
  const agentsPerWorkspace = new Map<string, number>()
  for (const target of targets) {
    if (target.kind !== TargetKind.Agent || target.agent.workspaceId === null) continue
    agentsPerWorkspace.set(target.agent.workspaceId, (agentsPerWorkspace.get(target.agent.workspaceId) ?? 0) + 1)
  }

  return targets.filter((target) => target.kind !== TargetKind.Workspace || agentsPerWorkspace.get(target.workspace.id) !== 1)
}

function compareTargets(left: Target, right: Target): number {
  return rankOf(left) - rankOf(right) || (updatedAtOf(right) ?? '').localeCompare(updatedAtOf(left) ?? '')
}

function rankOf(target: Target): number {
  return match(target)
    .with({ kind: TargetKind.Agent }, ({ agent }) => (isArchivedAgent(agent) ? 3 : 0))
    .with({ kind: TargetKind.Workspace }, () => 1)
    .with({ kind: TargetKind.Session }, () => 2)
    .exhaustive()
}

function updatedAtOf(target: Target): string | null {
  return match(target)
    .with({ kind: TargetKind.Agent }, ({ agent }) => agent.updatedAt)
    .with({ kind: TargetKind.Workspace }, ({ workspace }) => workspace.updatedAt)
    .with({ kind: TargetKind.Session }, ({ session }) => session.updatedAt)
    .exhaustive()
}
