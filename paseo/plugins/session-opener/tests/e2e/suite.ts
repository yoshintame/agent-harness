import { afterAll, beforeAll, describe, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'

import { type ImportResult, importRpc, type OpenerRow, type PlacementChoice, type Placements, placementsRpc, type Provider, type SearchResult, searchRpc } from '../../shared/contracts'
import { checkPreconditions, createLayout, E2E_ENABLED, type IsolatedPaseo, PLUGIN_ID, type PaseoLayout, removeLayout, sleep, startIsolatedPaseo } from './harness'
import { type ResponsesStub, startResponsesStub } from './responses-stub'
import { git } from './session-fixtures'

const SUITE_START_TIMEOUT_MS = 120_000
const SCENARIO_TIMEOUT_MS = 120_000
const SEARCH_SETTLE_MS = 15_000

export interface E2eSuite {
  scenario(name: string, run: (paseo: IsolatedPaseo) => Promise<void>, timeoutMs?: number): void
}

export function describeE2e(name: string, body: (suite: E2eSuite) => void): void {
  describe.skipIf(!E2E_ENABLED)(name, () => {
    let stub: ResponsesStub | null = null
    let layout: PaseoLayout | null = null
    let paseo: IsolatedPaseo | null = null

    beforeAll(async () => {
      checkPreconditions()
      const startedAt = performance.now()
      stub = startResponsesStub()
      layout = createLayout()
      paseo = await startIsolatedPaseo({ layout, stubUrl: stub.url })
      console.log(`[e2e] ${name}: isolated daemon on port ${paseo.port} with ${PLUGIN_ID} ready in ${Math.round(performance.now() - startedAt)} ms`)
    }, SUITE_START_TIMEOUT_MS)

    afterAll(async () => {
      await paseo?.stop()
      stub?.stop()
      if (layout !== null) removeLayout(layout)
    }, SUITE_START_TIMEOUT_MS)

    body({
      scenario: (scenarioName, run, timeoutMs = SCENARIO_TIMEOUT_MS) =>
        test(
          scenarioName,
          async () => {
            if (paseo === null) throw new Error('the isolated Paseo daemon did not start')
            const startedAt = performance.now()
            try {
              await run(paseo)
              console.log(`[e2e] pass ${scenarioName} (${Math.round(performance.now() - startedAt)} ms)`)
            } catch (error) {
              console.error(`[e2e] FAIL ${scenarioName} (${Math.round(performance.now() - startedAt)} ms)\n--- diagnostics\n${await paseo.diagnostics()}`)
              throw error
            }
          },
          timeoutMs,
        ),
    })
  })
}

export interface SearchSettledInput {
  paseo: IsolatedPaseo
  query: string
  until: (rows: OpenerRow[]) => boolean
}

export async function searchSettled({ paseo, query, until }: SearchSettledInput): Promise<SearchResult> {
  const deadline = Date.now() + SEARCH_SETTLE_MS
  let last = await paseo.rpc(searchRpc, { query })

  while (!until(last.rows)) {
    if (Date.now() > deadline) throw new Error(`search "${query}" did not settle, last rows: ${JSON.stringify(last.rows.map(briefOf))}`)
    await sleep(200)
    last = await paseo.rpc(searchRpc, { query })
  }

  return last
}

export function hasRow(kind: OpenerRow['kind'], id: string): (rows: OpenerRow[]) => boolean {
  return (rows) => rows.some((row) => row.kind === kind && row.id === id)
}

export function briefOf(row: OpenerRow): Record<string, unknown> {
  return {
    kind: row.kind,
    id: row.id,
    title: row.title,
    directoryMissing: row.directoryMissing,
    ...('provider' in row ? { provider: row.provider } : {}),
    ...('workspaceArchived' in row ? { workspaceArchived: row.workspaceArchived, hidden: row.hidden } : {}),
  }
}

export interface SessionKeyInput {
  paseo: IsolatedPaseo
  provider: Provider
  sessionId: string
}

export function placementsOf({ paseo, provider, sessionId }: SessionKeyInput): Promise<Placements> {
  return paseo.rpc(placementsRpc, { provider, sessionId })
}

export interface ImportInput extends SessionKeyInput {
  placement: PlacementChoice
}

export function importSession({ paseo, provider, sessionId, placement }: ImportInput): Promise<ImportResult> {
  return paseo.rpc(importRpc, { provider, sessionId, placement })
}

export interface AgentState {
  archived: boolean
  title: string | null
  workspaceId: string | null
  cwd: string
}

export async function agentStateOf(paseo: IsolatedPaseo, agentId: string): Promise<AgentState | null> {
  const found = await paseo.client.fetchAgent(agentId)
  if (found === null) return null

  return { archived: Boolean(found.agent.archivedAt), title: found.agent.title ?? null, workspaceId: found.agent.workspaceId ?? null, cwd: found.agent.cwd }
}

export enum WorkspaceState {
  Active = 'active',
  Archived = 'archived',
  Unknown = 'unknown',
}

export async function workspaceStateOf(paseo: IsolatedPaseo, workspaceId: string): Promise<WorkspaceState> {
  const active = await paseo.client.fetchWorkspaces({ includeBackground: true })
  if (active.entries.some(({ id }) => id === workspaceId)) return WorkspaceState.Active
  const archived = await paseo.client.listArchivedWorkspaces({ limit: 50, workspaceId, includeBackground: true })

  return archived.workspaces.some((workspace) => workspace.workspaceId === workspaceId) ? WorkspaceState.Archived : WorkspaceState.Unknown
}

export interface OpenedWorkspace {
  workspaceId: string
  projectId: string
}

export async function openDirectory(paseo: IsolatedPaseo, path: string): Promise<OpenedWorkspace> {
  const { workspace, error } = await paseo.client.openProject(path)
  if (!workspace) throw new Error(`opening ${path} in Paseo failed: ${error ?? 'no workspace'}`)

  return { workspaceId: workspace.id, projectId: workspace.projectId }
}

export interface DirectoryWorkspaceInput {
  paseo: IsolatedPaseo
  path: string
  projectId: string
  background?: boolean
}

export async function createDirectoryWorkspace({ paseo, path, projectId, background }: DirectoryWorkspaceInput): Promise<string> {
  const { workspace, error } = await paseo.client.createWorkspace({ source: { kind: 'directory', path, projectId }, ...(background === undefined ? {} : { background }) })
  if (!workspace) throw new Error(`creating a workspace on ${path} failed: ${error ?? 'no workspace'}`)

  return workspace.id
}

export interface DirectoryFacts {
  exists: boolean
  entries: string[]
  branch: string | null
}

export function directoryFactsOf(path: string): DirectoryFacts {
  if (!existsSync(path)) return { exists: false, entries: [], branch: null }
  const entries = readdirSync(path).toSorted()
  const branch = entries.includes('.git') ? git(path, ['rev-parse', '--abbrev-ref', 'HEAD']) : null

  return { exists: true, entries, branch }
}
