import { existsSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'

import { rowWarningsOf } from '../../client/recovery-text'
import { kindPresentationOf } from '../../client/row-presentation'
import { MatchKind, type OpenerRow, type SearchResult, searchRpc } from '../../shared/contracts'
import { checkPreconditions, createLayout, DaemonProcesses, type IsolatedPaseo, type PaseoLayout, startIsolatedPaseo } from './harness'
import { APP_DIST, createPlaygroundWebUi, playgroundScreenUrl } from './playground-web-ui'
import { type ResponsesStub, startResponsesStub } from './responses-stub'
import {
  OriginBranch,
  seedAgentOfArchivedWorkspace,
  seedAgentOfRemovedProject,
  seedArchivedAgent,
  seedArchivedPaseoWorktree,
  seedArchivedPaseoWorktreeOfPushedBranch,
  seedArchivedPaseoWorktreeOfSubdirectoryProject,
  seedCodexSessionBelowProject,
  seedCodexSessionInDeletedWorktree,
  seedHiddenWorkspaceAgent,
  seedIdAndNameMatch,
  seedLiveAgentInDeletedWorktree,
  seedLiveAgents,
  seedSessionBelowDeletedWorktree,
  seedSessionInGoneDirectory,
  seedSessionInTwoDirectories,
  seedSessionWithoutCwd,
  seedTitledSessions,
  seedWorkspaceMatches,
} from './seeds'
import { searchSettled } from './suite'

const PLUGIN_ID = 'session-opener-playground'

interface Scenario {
  query: string
  covers: string
  expectedRows: string[]
  action: string
  seed: (paseo: IsolatedPaseo) => Promise<unknown>
}

const sweptScenario: Scenario = {
  query: 'swept',
  covers: 'live agent whose worktree was deleted, then archived by the directory_missing sweep on restart',
  expectedRows: ['[archived, directory missing, workspace archived] swept deleted worktree'],
  action: '"Unarchive and open": the dialog says Paseo will restore its worktree on branch swept-feature; then the agent opens live',
  seed: (paseo) => seedLiveAgentInDeletedWorktree({ paseo, tag: 'swept' }),
}

const sweptWithoutBranch: Scenario = {
  query: 'lost-branch',
  covers: 'agent swept after its worktree directory and local branch were deleted, with no origin',
  expectedRows: ['[archived, directory missing, workspace archived] lost-branch deleted worktree'],
  action: '"Unarchive and open": the dialog says an empty folder will be created; check the session history after opening',
  seed: (paseo) => seedLiveAgentInDeletedWorktree({ paseo, tag: 'lost-branch', deleteBranch: true }),
}

const scenarios: Scenario[] = [
  {
    query: 'live-duo',
    covers: 'live Claude and Codex agents',
    expectedRows: ['[live] live-duo claude live', '[live] live-duo codex live', '[workspace] live-duo-repo'],
    action: 'Enter opens the selected agent (or the workspace)',
    seed: (paseo) => seedLiveAgents({ paseo, tag: 'live-duo' }),
  },
  {
    query: 'shelved-agent archived',
    covers: 'archived agent, workspace active',
    expectedRows: ['[archived] shelved-agent archived agent'],
    action: 'Enter views it without unarchiving; "Unarchive and open" brings it back live with no dialog',
    seed: (paseo) => seedArchivedAgent({ paseo, tag: 'shelved-agent' }),
  },
  {
    query: 'archived-ws',
    covers: 'agent of an explicitly archived workspace',
    expectedRows: ['[archived, workspace archived] archived-ws archived workspace'],
    action: '"Unarchive and open" restores the workspace first, then the agent is live in it',
    seed: (paseo) => seedAgentOfArchivedWorkspace({ paseo, tag: 'archived-ws' }),
  },
  {
    query: 'hidden-ws',
    covers: 'agent in a hidden (background) workspace, and a free session on the same folder',
    expectedRows: ['[live] hidden-ws hidden agent', '[not in Paseo] hidden-ws free session', '[workspace] hidden-ws-repo'],
    action: 'agent row says "in a hidden workspace", Enter opens it; Enter on the session offers only the visible workspace, the project is labelled "(this directory)"',
    seed: (paseo) => seedHiddenWorkspaceAgent({ paseo, tag: 'hidden-ws' }),
  },
  {
    query: 'ws-match',
    covers: 'workspace matches: no agent, one agent (folded into it), two agents',
    expectedRows: ['[live] ws-match pair agent a', '[live] ws-match pair agent b', '[live] ws-match single agent', '[workspace] ws-match-pair', '[workspace] ws-match-zero'],
    action: 'Enter on a workspace row opens the workspace',
    seed: (paseo) => seedWorkspaceMatches({ paseo, tag: 'ws-match' }),
  },
  {
    query: 'naming-titles',
    covers: 'Claude sessions not in Paseo titled by custom title, by AI title, untitled',
    expectedRows: ['[not in Paseo] naming ai only', '[not in Paseo] naming custom new', '[not in Paseo] untitled'],
    action: 'Enter opens the import modal: no workspace on the folder and no project, so pick "New workspace in project"',
    seed: async (paseo) => seedTitledSessions({ paseo, tag: 'naming' }),
  },
  {
    query: 'codex-sub',
    covers: 'Codex session not in Paseo, in a subfolder of a project',
    expectedRows: ['[not in Paseo] codex-sub codex', '[workspace] codex-sub-repo'],
    action: 'Enter: import modal preselects a new workspace in codex-sub-repo, labelled "(contains this directory)"; Import opens the agent',
    seed: (paseo) => seedCodexSessionBelowProject({ paseo, tag: 'codex-sub' }),
  },
  {
    query: 'no-cwd',
    covers: 'transcript that records no working directory',
    expectedRows: ['[not in Paseo] no-cwd no cwd', '[workspace] no-cwd-repo'],
    action: 'Enter: the modal says the session records no working directory, import is not possible',
    seed: (paseo) => seedSessionWithoutCwd({ paseo, tag: 'no-cwd' }),
  },
  {
    query: 'cafe',
    covers: 'query that is both an id prefix (cafe0000-…) and part of a name',
    expectedRows: ['[not in Paseo] notes about cafe', '[not in Paseo, id match] idpair-cafe by id'],
    action: 'a notice explains the ambiguity, the name match comes first, Enter imports the name match',
    seed: async (paseo) => seedIdAndNameMatch({ paseo, tag: 'idpair-cafe', prefix: 'cafe' }),
  },
  {
    query: 'face',
    covers: 'the same with face',
    expectedRows: ['[not in Paseo] notes about face', '[not in Paseo, id match] idpair-face by id'],
    action: 'as for cafe',
    seed: async (paseo) => seedIdAndNameMatch({ paseo, tag: 'idpair-face', prefix: 'face' }),
  },
  {
    query: 'two-dirs',
    covers: 'one session that ran in two folders',
    expectedRows: ['[not in Paseo] two-dirs two dirs', '[workspace] two-dirs-first'],
    action: 'the row lists both folders; Enter offers the workspace on two-dirs-first',
    seed: (paseo) => seedSessionInTwoDirectories({ paseo, tag: 'two-dirs' }),
  },
  {
    query: 'gone-folder',
    covers: 'session whose folder was deleted and was no worktree',
    expectedRows: ['[not in Paseo, directory missing] gone-folder gone dir', '[workspace] gone-folder-root'],
    action: 'Enter: the modal says an empty folder will be created (history comes back, code does not); Import creates it',
    seed: (paseo) => seedSessionInGoneDirectory({ paseo, tag: 'gone-folder' }),
  },
  {
    query: 'gone-tree',
    covers: 'Codex session in a deleted worktree that git still registers, branch alive',
    expectedRows: ['[not in Paseo, directory missing] gone-tree gone worktree'],
    action: 'Enter: the modal says the folder will be restored as a worktree on branch gone-tree-feature',
    seed: (paseo) => seedCodexSessionInDeletedWorktree({ paseo, tag: 'gone-tree' }),
  },
  {
    query: 'nested-tree',
    covers: 'session in a folder below a deleted registered worktree',
    expectedRows: ['[not in Paseo, directory missing] nested-tree nested in gone worktree'],
    action: 'Enter: the modal says its worktree root will be restored on branch nested-tree-feature, the session runs in packages/api',
    seed: (paseo) => seedSessionBelowDeletedWorktree({ paseo, tag: 'nested-tree' }),
  },
  {
    query: 'gone-live',
    covers: 'live agent whose worktree folder was deleted (no restart yet)',
    expectedRows: ['[live, directory missing] gone-live deleted worktree'],
    action: 'Enter opens the agent; the row warns the directory is missing',
    seed: (paseo) => seedLiveAgentInDeletedWorktree({ paseo, tag: 'gone-live' }),
  },
  {
    query: 'paseo-branch',
    covers: 'archived Paseo worktree workspace, branch alive',
    expectedRows: ['[archived, directory missing, workspace archived] paseo-branch paseo worktree'],
    action: '"Unarchive and open": the dialog says Paseo will restore its worktree on branch paseo-branch-feature',
    seed: (paseo) => seedArchivedPaseoWorktree({ paseo, tag: 'paseo-branch', deleteBranch: false }),
  },
  {
    query: 'paseo-nobranch',
    covers: 'archived Paseo worktree workspace, branch deleted',
    expectedRows: ['[archived, directory missing, workspace archived] paseo-nobranch paseo worktree'],
    action: '"Unarchive and open": the dialog says an empty folder will be created; then the agent opens live',
    seed: (paseo) => seedArchivedPaseoWorktree({ paseo, tag: 'paseo-nobranch', deleteBranch: true }),
  },
  {
    query: 'paseo-merged',
    covers: 'archived Paseo worktree whose branch was merged: deleted locally and on origin',
    expectedRows: ['[archived, directory missing, workspace archived] paseo-merged pushed paseo worktree'],
    action: '"Unarchive and open": the dialog says an empty folder will be created (Paseo is not asked to fetch the branch); then the agent opens live',
    seed: (paseo) => seedArchivedPaseoWorktreeOfPushedBranch({ paseo, tag: 'paseo-merged', origin: OriginBranch.Deleted }),
  },
  {
    query: 'paseo-stale',
    covers: 'archived Paseo worktree whose branch was deleted locally and on origin, with stale tracking refs of origin and upstream left behind',
    expectedRows: ['[archived, directory missing, workspace archived] paseo-stale pushed paseo worktree'],
    action: '"Unarchive and open": the dialog says an empty folder will be created (origin was asked and no longer has the branch); then the agent opens live',
    seed: (paseo) => seedArchivedPaseoWorktreeOfPushedBranch({ paseo, tag: 'paseo-stale', origin: OriginBranch.DeletedButTrackedWithUpstream }),
  },
  {
    query: 'paseo-offline',
    covers: 'archived Paseo worktree whose branch is gone locally and whose origin cannot be reached',
    expectedRows: ['[archived, directory missing, workspace archived] paseo-offline pushed paseo worktree'],
    action: '"Unarchive and open": the dialog says Paseo will try to fetch the branch from origin, which could not be reached; the toast then says Paseo could not restore the worktree (Unknown branch) and an empty folder was created',
    seed: (paseo) => seedArchivedPaseoWorktreeOfPushedBranch({ paseo, tag: 'paseo-offline', origin: OriginBranch.Unreachable }),
  },
  {
    query: 'paseo-subdir',
    covers: 'archived Paseo worktree of a project rooted in a subfolder (app/) of its repo',
    expectedRows: ['[archived, directory missing, workspace archived] paseo-subdir nested paseo worktree'],
    action: '"Unarchive and open": Paseo recreates the worktree at its root, the agent comes back in its app folder',
    seed: (paseo) => seedArchivedPaseoWorktreeOfSubdirectoryProject({ paseo, tag: 'paseo-subdir' }),
  },
  {
    query: 'removed-proj',
    covers: 'agent whose project was removed from Paseo',
    expectedRows: ['[not in Paseo] removed-proj removed project'],
    action: 'add the folder removed-proj-repo as a project in Paseo first, then Enter → Import: the toast says the earlier agent was restored',
    seed: (paseo) => seedAgentOfRemovedProject({ paseo, tag: 'removed-proj' }),
  },
]

const daemons = new DaemonProcesses()
let stub: ResponsesStub | null = null
let layout: PaseoLayout | null = null
let paseo: IsolatedPaseo | null = null
let tearingDown: Promise<void> | null = null

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    if (tearingDown === null) console.log(`\n${signal}: stopping the playground`)
    void teardown().then(() => process.exit(0))
  })
}

await main().catch(async (error: unknown) => {
  if (tearingDown !== null) {
    await tearingDown
    return
  }
  console.error('playground failed:', error)
  await teardown()
  process.exit(1)
})

async function main(): Promise<void> {
  checkPreconditions()
  if (!existsSync(APP_DIST)) throw new Error(`no Paseo web app bundle at ${APP_DIST}; set PASEO_APP_DIST to the app-dist folder of Paseo.app`)

  stub = startResponsesStub()
  layout = createLayout()
  console.log(`Starting an isolated Paseo daemon with test data only (home ${layout.root})…`)
  const webUi = createPlaygroundWebUi({ appDist: APP_DIST, target: join(layout.root, 'web-ui'), runId: basename(layout.root) })
  const daemon = await startIsolatedPaseo({ layout, stubUrl: stub.url, pluginId: PLUGIN_ID, webUi, daemons })
  paseo = daemon

  console.log('Seeding…')
  await sweptScenario.seed(daemon)
  await sweptWithoutBranch.seed(daemon)
  await daemon.restart()
  for (const scenario of scenarios) await scenario.seed(daemon)

  const all = [sweptScenario, sweptWithoutBranch, ...scenarios]
  const observed = await Promise.all(all.map((scenario) => observedRowsOf({ paseo: daemon, scenario })))
  printGuide({ paseo: daemon, scenarios: all, observed })
  await new Promise(() => undefined)
}

interface ObservedRowsInput {
  paseo: IsolatedPaseo
  scenario: Scenario
}

async function observedRowsOf({ paseo: daemon, scenario }: ObservedRowsInput): Promise<string[]> {
  const expected = scenario.expectedRows.toSorted().join('\n')
  const settled = await searchSettled({ paseo: daemon, query: scenario.query, until: (rows) => summariesOf({ rows, idAndNameMatched: true }).toSorted().join('\n') === expected }).catch(() => null)
  const result: SearchResult = settled ?? (await daemon.rpc(searchRpc, { query: scenario.query }))

  return summariesOf(result)
}

function summariesOf({ rows, idAndNameMatched }: Pick<SearchResult, 'rows' | 'idAndNameMatched'>): string[] {
  return rows.map((row) => summaryOf({ row, markIdMatch: idAndNameMatched }))
}

interface SummaryInput {
  row: OpenerRow
  markIdMatch: boolean
}

function summaryOf({ row, markIdMatch }: SummaryInput): string {
  const badges = [kindPresentationOf(row.kind).label, ...rowWarningsOf(row), ...(markIdMatch && row.matchedBy === MatchKind.Id ? ['id match'] : [])]

  return `[${badges.join(', ')}] ${row.title?.trim() || 'untitled'}`
}

interface PrintGuideInput {
  paseo: IsolatedPaseo
  scenarios: Scenario[]
  observed: string[][]
}

function printGuide({ paseo: daemon, scenarios: all, observed }: PrintGuideInput): void {
  const origin = `http://127.0.0.1:${daemon.port}`
  const serverId = daemon.client.getLastServerInfoMessage()?.serverId ?? null
  const screenUrl = playgroundScreenUrl(daemon)
  const mismatches = all.filter((scenario, index) => scenario.expectedRows.toSorted().join('\n') !== (observed[index] ?? []).toSorted().join('\n'))

  const lines = [
    '',
    '=== Session opener playground (test data only, your real sessions are untouched) ===',
    '',
    `1. Open ${origin} in a browser.`,
    '   The page talks only to this daemon and refuses connections to any other, your real daemon on localhost:6767 included;',
    '   it runs the plugin without the approval prompt, in this origin only.',
    `   An orange badge at the bottom reads "Session opener playground: daemon 127.0.0.1:${daemon.port}, test data only". A page without it is not the playground.`,
    `2. Open the screen: ${screenUrl}\n   or Command Center (Cmd+K) → "Open session".`,
    '',
    'Cheat sheet: type the query → expected rows [badges] → what to try',
    '',
    ...all.flatMap((scenario, index) => [
      `• ${scenario.query}  —  ${scenario.covers}`,
      ...scenario.expectedRows.map((row) => `    ${row}`),
      `    → ${scenario.action}`,
      ...(mismatches.includes(scenario) ? [`    ! search returned instead: ${(observed[index] ?? []).join(' | ') || 'nothing'}`] : []),
    ]),
    '',
    'An empty query lists recent agents and sessions. Every action changes only this throwaway daemon.',
    mismatches.length === 0 ? `Self-check: all ${all.length} queries return the rows above.` : `Self-check: ${mismatches.length} of ${all.length} queries differ, see "!" lines.`,
    `Daemon: 127.0.0.1:${daemon.port}, server id ${serverId ?? 'unknown'}, home ${daemon.layout.root}`,
    `Daemon log: ${daemon.layout.root}/daemon.log`,
    'Press Ctrl-C to stop the daemon and delete all playground data.',
  ]
  console.log(lines.join('\n'))
}

function teardown(): Promise<void> {
  tearingDown ??= (async () => {
    await daemons.stopAll().catch((error: unknown) => console.error('stopping the daemon failed:', error))
    await paseo?.stop().catch((error: unknown) => console.error('closing the daemon connection failed:', error))
    stub?.stop()
    if (layout !== null) {
      rmSync(layout.root, { recursive: true, force: true })
      console.log(`Removed ${layout.root}`)
    }
  })()

  return tearingDown
}
