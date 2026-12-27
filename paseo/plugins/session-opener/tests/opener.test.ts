import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { type DirectoryRecovery, MatchKind, PlacementChoiceKind, ProjectRelation, Provider, RecoveryKind, RowKind } from '../shared/contracts'
import { type ArchivedWorkspace, DaemonUnreachableError, daemonUrlOf, type ImportedAgent, type ImportRequest, importSessionInto, ImportTimeoutError, localCredentialOf, type PaseoWorktreeRestore } from '../server/daemon-import'
import { type DirectoryPort, PaseoBranchRestore, type RecoveryPlanRequest } from '../server/directory-recovery'
import { SessionOpener, type SessionSource } from '../server/opener'
import type { CreateWorkspaceRequest, PaseoDirectory, PaseoPort } from '../server/paseo-directory'
import type { ProjectEntry, ProviderSession } from '../server/session-target'
import { agent, CLAUDE_ID, CODEX_ID, claudeSession, codexSession, dir, project, scratchDir, workspace } from './fixtures'

const scratch = scratchDir('session-opener-opener-')
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

interface FakePaseo extends PaseoPort {
  calls: string[]
}

interface FakePaseoInput {
  directory: PaseoDirectory
  laterDirectory?: PaseoDirectory
  archivedById?: Record<string, boolean>
  createdWorkspaceId?: string
  onCreateWorkspace?: () => void
}

function fakePaseo({ directory, laterDirectory = directory, archivedById = {}, createdWorkspaceId = 'wks_created', onCreateWorkspace }: FakePaseoInput): FakePaseo {
  const calls: string[] = []

  return {
    calls,
    loadDirectory: async () => {
      calls.push('loadDirectory')
      return calls.filter((call) => call === 'loadDirectory').length === 1 ? directory : laterDirectory
    },
    createWorkspace: async ({ projectId, cwd }: CreateWorkspaceRequest) => {
      calls.push(`createWorkspace ${projectId} ${cwd}`)
      onCreateWorkspace?.()
      return createdWorkspaceId
    },
    archiveWorkspace: async (workspaceId) => {
      calls.push(`archiveWorkspace ${workspaceId}`)
    },
    isAgentArchived: async (agentId) => archivedById[agentId] ?? null,
    reloadAgent: async (agentId) => {
      calls.push(`reloadAgent ${agentId}`)
    },
  }
}

function sessionSource(sessions: ProviderSession[]): SessionSource {
  return {
    sessions: async () => sessions,
    find: async ({ provider, sessionId }) => sessions.find((session) => session.provider === provider && session.sessionId === sessionId) ?? null,
  }
}

interface FakeDirectoriesInput {
  missing?: string[]
  recoveryByPath?: Record<string, DirectoryRecovery>
  restorableByRepo?: Record<string, string[]>
  originUnreachableByRepo?: Record<string, string[]>
  applyErrors?: Partial<Record<RecoveryKind, Error>>
  events?: string[]
  plans?: RecoveryPlanRequest[]
}

function fakeDirectories({ missing = [], recoveryByPath = {}, restorableByRepo = {}, originUnreachableByRepo = {}, applyErrors = {}, events = [], plans = [] }: FakeDirectoriesInput = {}): DirectoryPort {
  return {
    exists: async (path) => !missing.includes(path),
    plan: async (request) => {
      plans.push(request)
      return missing.includes(request.path) ? (recoveryByPath[request.path] ?? { kind: RecoveryKind.EmptyFolder }) : { kind: RecoveryKind.Present }
    },
    apply: async ({ path, recovery }) => {
      events.push(`apply ${recovery.kind} ${path}`)
      const failure = applyErrors[recovery.kind]
      if (failure !== undefined) throw failure
      return {
        undo: async () => {
          events.push(`undo ${recovery.kind} ${path}`)
        },
      }
    },
    paseoBranchRestoreOf: async ({ repo, branch }) => {
      if ((restorableByRepo[repo] ?? []).includes(branch)) return PaseoBranchRestore.Restorable
      return (originUnreachableByRepo[repo] ?? []).includes(branch) ? PaseoBranchRestore.OriginUnreachable : PaseoBranchRestore.Refused
    },
  }
}

interface OpenerOverInput {
  sessions: ProviderSession[]
  imports?: ImportRequest[]
  importError?: Error | null
  imported?: Partial<ImportedAgent>
  archivedWorkspaces?: Record<string, ArchivedWorkspace>
  worktreeRestores?: Record<string, PaseoWorktreeRestore>
  restoreErrors?: (Error | null)[]
  archivedAfterRestore?: (boolean | Error)[]
  directories?: DirectoryPort
  events?: string[]
  clock?: { now: number }
}

const IMPORT_DEADLINE_MS = 20_000

function openerOver({ sessions, imports = [], importError = null, imported = {}, archivedWorkspaces = {}, worktreeRestores = {}, restoreErrors = [], archivedAfterRestore = [], directories = fakeDirectories(), events = [], clock = { now: 0 } }: OpenerOverInput): SessionOpener {
  return new SessionOpener({
    sessions: sessionSource(sessions),
    connectDaemon: (use) =>
      use({
        importSession: async (request) => {
          imports.push(request)
          events.push(`importSession ${request.workspaceId}`)
          if (importError !== null) throw importError
          return { id: 'agent-imported', title: null, createdAt: new Date(clock.now).toISOString(), ...imported }
        },
        setCodexImportMode: async (agentId) => {
          events.push(`setCodexImportMode ${agentId}`)
        },
        renameAgent: async ({ agentId, title }) => {
          events.push(`renameAgent ${agentId} ${title}`)
        },
        restoreWorkspace: async (workspaceId) => {
          events.push(`restoreWorkspace ${workspaceId}`)
          const failure = restoreErrors.shift()
          if (failure) throw failure
        },
        archivedWorkspace: async (workspaceId) => archivedWorkspaces[workspaceId] ?? null,
        worktreeRestoreOf: async (workspaceId) => worktreeRestores[workspaceId] ?? null,
        isWorkspaceArchived: async (workspaceId) => {
          events.push(`isWorkspaceArchived ${workspaceId}`)
          const state = archivedAfterRestore.shift() ?? true
          if (state instanceof Error) throw state
          return state
        },
      }),
    directories,
    directoryMaxAgeMs: 1000,
    importDeadlineMs: IMPORT_DEADLINE_MS,
    now: () => clock.now,
  })
}

const providerRefused = new Error('import_agent_request failed: provider refused')

const emptyDirectory: PaseoDirectory = { agents: [], workspaces: [], projects: [] }
const repoWorkspace = workspace({ id: 'wks_repo', name: 'Repo', directory: dir('/work/repo'), projectName: 'repo' })
const repoProject = { id: 'prj_repo', name: 'repo', root: dir('/work/repo') }

describe('search', () => {
  test('an empty query lists recent live agents and sessions', async () => {
    const live = agent({ id: 'live', updatedAt: '2026-12-10T00:00:00.000Z' })
    const opener = openerOver({ sessions: [codexSession({ updatedAt: '2026-12-11T00:00:00.000Z' })] })

    const result = await opener.search({ query: '  ', port: fakePaseo({ directory: { ...emptyDirectory, agents: [live, agent({ id: 'gone', archived: true, sessionId: null })] } }) })

    expect({ ...result, rows: result.rows.map(({ kind, id, matchedBy }) => ({ kind, id, matchedBy })) }).toEqual({
      rows: [
        { kind: RowKind.Session, id: CODEX_ID, matchedBy: MatchKind.Recent },
        { kind: RowKind.LiveAgent, id: 'live', matchedBy: MatchKind.Recent },
      ],
      total: 2,
      idAndNameMatched: false,
      sessionCount: 1,
    })
  })

  test('a hex-looking query lists name matches before id-prefix matches and flags the ambiguity', async () => {
    const opener = openerOver({ sessions: [claudeSession({ title: 'unrelated' })] })
    const named = agent({ id: 'a1', title: '7c1f', sessionId: null, workspaceId: null })

    const result = await opener.search({ query: '7c1f', port: fakePaseo({ directory: { ...emptyDirectory, agents: [named] } }) })

    expect({ idAndNameMatched: result.idAndNameMatched, rows: result.rows.map(({ kind, id, matchedBy }) => ({ kind, id, matchedBy })) }).toEqual({
      idAndNameMatched: true,
      rows: [
        { kind: RowKind.LiveAgent, id: 'a1', matchedBy: MatchKind.Name },
        { kind: RowKind.Session, id: CLAUDE_ID, matchedBy: MatchKind.Id },
      ],
    })
  })

  test('an id prefix that also occurs only in a worktree directory lists the id match alone, with no name ambiguity', async () => {
    const opener = openerOver({ sessions: [claudeSession({ title: 'review notes' })] })
    const inWorktree = agent({ id: 'a1', title: 'ship it', cwd: '/Users/me/.paseo/worktrees/7c1fdn5j/repo', sessionId: null, workspaceId: null })

    const result = await opener.search({ query: '7c1f', port: fakePaseo({ directory: { ...emptyDirectory, agents: [inWorktree] } }) })

    expect({ idAndNameMatched: result.idAndNameMatched, total: result.total, rows: result.rows.map(({ kind, id, matchedBy }) => ({ kind, id, matchedBy })) }).toEqual({
      idAndNameMatched: false,
      total: 1,
      rows: [{ kind: RowKind.Session, id: CLAUDE_ID, matchedBy: MatchKind.Id }],
    })
  })

  test('rows say whether an agent is archived or sits in a hidden workspace, and whether a workspace is hidden', async () => {
    const opener = openerOver({ sessions: [] })
    const directory = {
      ...emptyDirectory,
      agents: [agent({ id: 'archived', title: 'probe a', archived: true, workspaceId: null }), agent({ id: 'child', title: 'probe b', hidden: true, workspaceId: null, sessionId: null })],
      workspaces: [workspace({ id: 'wks_hidden', name: 'probe c', background: true })],
    }

    const { rows } = await opener.search({ query: 'probe', port: fakePaseo({ directory }) })

    expect(rows.map((row) => ('hidden' in row ? { kind: row.kind, id: row.id, hidden: row.hidden } : { kind: row.kind, id: row.id }))).toEqual([
      { kind: RowKind.LiveAgent, id: 'child', hidden: true },
      { kind: RowKind.HiddenWorkspace, id: 'wks_hidden' },
      { kind: RowKind.ArchivedAgent, id: 'archived', hidden: false },
    ])
  })

  test('agent and workspace rows carry what the screen shows, a workspace row has no provider', async () => {
    const opener = openerOver({ sessions: [] })
    const directory = { ...emptyDirectory, agents: [agent({ title: 'probe agent' })], workspaces: [workspace({ id: 'wks_p', name: 'probe space', directory: null })] }

    const { rows } = await opener.search({ query: 'probe', port: fakePaseo({ directory }) })

    expect(rows).toEqual([
      {
        kind: RowKind.LiveAgent,
        id: 'e0f3a3f2-8080-4b1b-a012-58ce01525f14',
        provider: 'claude',
        title: 'probe agent',
        directory: '/work/agent-skills',
        projectName: 'agent-skills',
        workspaceName: 'Harness flake',
        hidden: false,
        workspaceArchived: false,
        updatedAt: '2026-12-13T15:12:25.981Z',
        matchedBy: MatchKind.Name,
        directoryMissing: false,
      },
      { kind: RowKind.Workspace, id: 'wks_p', title: 'probe space', directory: null, projectName: 'agent-skills', updatedAt: '2026-12-13T15:12:25.979Z', matchedBy: MatchKind.Name, directoryMissing: false },
    ])
  })

  test('a session row carries what the screen shows and needs to import it', async () => {
    const opener = openerOver({ sessions: [codexSession()] })

    const { rows } = await opener.search({ query: CODEX_ID.slice(0, 8), port: fakePaseo({ directory: emptyDirectory }) })

    expect(rows).toEqual([
      {
        kind: RowKind.Session,
        id: CODEX_ID,
        provider: Provider.Codex,
        title: 'Guardian review',
        directory: '/work/repo',
        updatedAt: '2026-12-02T10:07:20.121Z',
        matchedBy: MatchKind.Id,
        directoryMissing: false,
      },
    ])
  })

  test('rows flag a directory that no longer exists, a session only when none of its directories is left', async () => {
    const opener = openerOver({
      sessions: [codexSession({ title: 'probe one', cwds: [dir('/work/gone'), dir('/work/here')] }), claudeSession({ title: 'probe two', cwds: [dir('/work/gone')] })],
      directories: fakeDirectories({ missing: ['/work/gone'] }),
    })
    const directory = {
      ...emptyDirectory,
      agents: [agent({ id: 'a-gone', title: 'probe three', cwd: '/work/gone', sessionId: null, workspaceId: null }), agent({ id: 'a-here', title: 'probe four', cwd: '/work/here', sessionId: null, workspaceId: null })],
      workspaces: [workspace({ id: 'wks_gone', name: 'probe five', directory: dir('/work/gone') }), workspace({ id: 'wks_none', name: 'probe six', directory: null })],
    }

    const { rows } = await opener.search({ query: 'probe', port: fakePaseo({ directory }) })

    expect(rows.map(({ id, directoryMissing }) => ({ id, directoryMissing }))).toEqual([
      { id: 'a-gone', directoryMissing: true },
      { id: 'a-here', directoryMissing: false },
      { id: 'wks_gone', directoryMissing: true },
      { id: 'wks_none', directoryMissing: false },
      { id: CODEX_ID, directoryMissing: false },
      { id: CLAUDE_ID, directoryMissing: true },
    ])
  })

  test('an agent whose workspace was archived under it is listed as archived, says why, and stays out of the recent list', async () => {
    const opener = openerOver({ sessions: [] })
    const swept = agent({ id: 'swept', title: 'probe swept', workspaceArchived: true, sessionId: null })
    const port = fakePaseo({ directory: { ...emptyDirectory, agents: [swept] } })

    const [found, recent] = [await opener.search({ query: 'probe', port }), await opener.search({ query: '', port })]

    expect({ found: found.rows.map((row) => ('workspaceArchived' in row ? { kind: row.kind, workspaceArchived: row.workspaceArchived } : null)), recent: recent.rows }).toEqual({
      found: [{ kind: RowKind.ArchivedAgent, workspaceArchived: true }],
      recent: [],
    })
  })

  test('searches within the directory max age reuse one Paseo listing, a later search lists again', async () => {
    const clock = { now: 0 }
    const opener = openerOver({ sessions: [], clock })
    const paseo = fakePaseo({ directory: emptyDirectory })

    await opener.search({ query: 'a', port: paseo })
    clock.now = 900
    await opener.search({ query: 'b', port: paseo })
    clock.now = 2500
    await opener.search({ query: 'c', port: paseo })

    expect(paseo.calls).toEqual(['loadDirectory', 'loadDirectory'])
  })
})

describe('placements', () => {
  test('offers the visible workspaces on the session directory and suggests the project rooted there', async () => {
    const opener = openerOver({ sessions: [codexSession()] })
    const hidden = workspace({ id: 'wks_hidden', directory: dir('/work/repo'), background: true })
    const directory = { ...emptyDirectory, workspaces: [workspace(), repoWorkspace, hidden], projects: [project, repoProject] }

    expect(await opener.placements({ provider: Provider.Codex, sessionId: CODEX_ID, port: fakePaseo({ directory }) })).toEqual({
      session: { provider: Provider.Codex, sessionId: CODEX_ID, title: 'Guardian review', directories: [{ path: '/work/repo', recovery: { kind: RecoveryKind.Present } }] },
      workspaces: [{ id: 'wks_repo', name: 'Repo', projectName: 'repo', directory: '/work/repo' }],
      projects: [
        { id: 'prj_repo', name: 'repo', root: '/work/repo', directory: '/work/repo', relation: ProjectRelation.Root },
        { id: project.id, name: 'agent-harness', root: '/work/agent-harness', directory: '/work/repo', relation: ProjectRelation.Unrelated },
      ],
      suggestedProjectId: 'prj_repo',
      problem: null,
    })
  })

  test('suggests the closest project rooted above the session directory, and none when no project contains it', async () => {
    const opener = openerOver({ sessions: [codexSession()] })
    const work = { id: 'prj_work', name: 'work', root: dir('/work') }
    const sibling = { id: 'prj_sibling', name: 'repo-two', root: dir('/work/repo-two') }

    const suggested = async (projects: ProjectEntry[]) => (await opener.placements({ provider: Provider.Codex, sessionId: CODEX_ID, port: fakePaseo({ directory: { ...emptyDirectory, projects } }) })).suggestedProjectId

    expect([await suggested([sibling, work]), await suggested([sibling, project])]).toEqual(['prj_work', null])
  })

  test('each project says which of the session directories an import into it uses and whether it contains that directory, and each directory what recreating it does', async () => {
    const session = codexSession({ cwds: [dir('/elsewhere/first'), dir('/work/repo/app')] })
    const opener = openerOver({ sessions: [session], directories: fakeDirectories({ missing: ['/elsewhere/first'] }) })
    const projects = [repoProject, project]

    const placements = await opener.placements({ provider: Provider.Codex, sessionId: CODEX_ID, port: fakePaseo({ directory: { ...emptyDirectory, projects } }) })

    expect({ directories: placements.session.directories, projects: placements.projects.map(({ id, directory, relation }) => ({ id, directory, relation })) }).toEqual({
      directories: [
        { path: '/elsewhere/first', recovery: { kind: RecoveryKind.EmptyFolder } },
        { path: '/work/repo/app', recovery: { kind: RecoveryKind.Present } },
      ],
      projects: [
        { id: 'prj_repo', directory: '/work/repo/app', relation: ProjectRelation.Ancestor },
        { id: project.id, directory: '/elsewhere/first', relation: ProjectRelation.Unrelated },
      ],
    })
  })

  test('lists the workspaces on the session directory most recently active first', async () => {
    const opener = openerOver({ sessions: [codexSession()] })
    const older = workspace({ id: 'wks_older', name: 'Older', directory: dir('/work/repo'), updatedAt: '2026-12-01T00:00:00.000Z' })
    const newer = workspace({ id: 'wks_newer', name: 'Newer', directory: dir('/work/repo'), updatedAt: '2026-12-09T00:00:00.000Z' })

    const { workspaces } = await opener.placements({ provider: Provider.Codex, sessionId: CODEX_ID, port: fakePaseo({ directory: { ...emptyDirectory, workspaces: [older, newer] } }) })

    expect(workspaces.map(({ id }) => id)).toEqual(['wks_newer', 'wks_older'])
  })

  test('names the problem when the session records no directory or is already an agent', async () => {
    const opener = openerOver({ sessions: [claudeSession({ cwds: [] }), codexSession()] })
    const directory = { ...emptyDirectory, agents: [agent({ id: 'holder', sessionId: CODEX_ID.toUpperCase() })] }
    const port = fakePaseo({ directory })

    expect([
      (await opener.placements({ provider: Provider.Claude, sessionId: CLAUDE_ID, port })).problem,
      (await opener.placements({ provider: Provider.Codex, sessionId: CODEX_ID, port })).problem,
    ]).toEqual([`claude session ${CLAUDE_ID} records no working directory, Paseo cannot import it`, `codex session ${CODEX_ID} is already in Paseo as agent holder`])
  })

  test('an unknown session is an error', async () => {
    const opener = openerOver({ sessions: [] })

    await expect(opener.placements({ provider: Provider.Codex, sessionId: CODEX_ID, port: fakePaseo({ directory: emptyDirectory }) })).rejects.toThrow(`no codex session ${CODEX_ID} on disk`)
  })
})

describe('import', () => {
  test('into an existing workspace imports with its id and the session directory, creating nothing', async () => {
    const imports: ImportRequest[] = []
    const opener = openerOver({ sessions: [codexSession()], imports })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, workspaces: [repoWorkspace] } })

    const result = await opener.import({ provider: Provider.Codex, sessionId: CODEX_ID, placement: { kind: PlacementChoiceKind.Workspace, workspaceId: 'wks_repo' }, port: paseo })

    expect({ result, imports, calls: paseo.calls }).toEqual({
      result: { agentId: 'agent-imported', workspaceId: 'wks_repo', createdWorkspace: false, restoredAgent: false, recovered: RecoveryKind.Present },
      imports: [{ provider: Provider.Codex, sessionId: CODEX_ID, cwd: '/work/repo', workspaceId: 'wks_repo', timeoutMs: IMPORT_DEADLINE_MS }],
      calls: ['loadDirectory'],
    })
  })

  test('into a new workspace creates it in the chosen project first, then imports into it with the time left before the deadline', async () => {
    const imports: ImportRequest[] = []
    const clock = { now: 0 }
    const opener = openerOver({ sessions: [codexSession()], imports, clock })
    const paseo = fakePaseo({
      directory: { ...emptyDirectory, projects: [repoProject] },
      onCreateWorkspace: () => {
        clock.now += 3000
      },
    })

    const result = await opener.import({ provider: Provider.Codex, sessionId: CODEX_ID, placement: { kind: PlacementChoiceKind.Project, projectId: 'prj_repo' }, port: paseo })

    expect({ result, imports, calls: paseo.calls }).toEqual({
      result: { agentId: 'agent-imported', workspaceId: 'wks_created', createdWorkspace: true, restoredAgent: false, recovered: RecoveryKind.Present },
      imports: [{ provider: Provider.Codex, sessionId: CODEX_ID, cwd: '/work/repo', workspaceId: 'wks_created', timeoutMs: IMPORT_DEADLINE_MS - 3000 }],
      calls: ['loadDirectory', 'createWorkspace prj_repo /work/repo'],
    })
  })

  test('an import that starts past its deadline still gets a minimal timeout', async () => {
    const imports: ImportRequest[] = []
    const clock = { now: 0 }
    const opener = openerOver({ sessions: [codexSession()], imports, clock })
    const paseo = fakePaseo({
      directory: { ...emptyDirectory, projects: [repoProject] },
      onCreateWorkspace: () => {
        clock.now += IMPORT_DEADLINE_MS + 5000
      },
    })

    await opener.import({ provider: Provider.Codex, sessionId: CODEX_ID, placement: { kind: PlacementChoiceKind.Project, projectId: 'prj_repo' }, port: paseo })

    expect(imports.map(({ timeoutMs }) => timeoutMs)).toEqual([1000])
  })

  test('a failed import archives the workspace it created once a fresh listing shows no agent took the session, and reports the failure', async () => {
    const opener = openerOver({ sessions: [codexSession()], importError: providerRefused })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, projects: [repoProject] } })

    const attempt = opener.import({ provider: Provider.Codex, sessionId: CODEX_ID, placement: { kind: PlacementChoiceKind.Project, projectId: 'prj_repo' }, port: paseo })

    await expect(attempt).rejects.toThrow('import_agent_request failed: provider refused')
    await attempt.catch(() => undefined)
    expect(paseo.calls).toEqual(['loadDirectory', 'createWorkspace prj_repo /work/repo', 'loadDirectory', 'archiveWorkspace wks_created'])
  })

  test('a failed import whose agent shows up in a fresh listing keeps the created workspace and returns that agent', async () => {
    const clock = { now: Date.parse('2026-12-14T10:00:00.000Z') }
    const opener = openerOver({ sessions: [codexSession()], importError: new Error('Request timed out'), clock })
    const late = agent({ id: 'agent-late', title: 'Guardian review', sessionId: CODEX_ID, workspaceId: 'wks_created', createdAt: '2026-12-14T10:00:05.000Z' })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, projects: [repoProject] }, laterDirectory: { ...emptyDirectory, agents: [late], projects: [repoProject] } })

    const result = await opener.import({ provider: Provider.Codex, sessionId: CODEX_ID, placement: { kind: PlacementChoiceKind.Project, projectId: 'prj_repo' }, port: paseo })

    expect({ result, calls: paseo.calls }).toEqual({
      result: { agentId: 'agent-late', workspaceId: 'wks_created', createdWorkspace: true, restoredAgent: false, recovered: RecoveryKind.Present },
      calls: ['loadDirectory', 'createWorkspace prj_repo /work/repo', 'loadDirectory'],
    })
  })

  test('an agent found in a fresh listing after a failed or timed-out import is named like the list row when Paseo created it, and keeps its title when Paseo brought it back', async () => {
    const startedAt = Date.parse('2026-12-14T10:00:00.000Z')
    const settle = async (importError: Error, holder: { title: string | null; createdAt: string }) => {
      const events: string[] = []
      const opener = openerOver({ sessions: [codexSession()], importError, events, clock: { now: startedAt } })
      const found = agent({ id: 'agent-found', sessionId: CODEX_ID, workspaceId: 'wks_repo', ...holder })
      const paseo = fakePaseo({ directory: { ...emptyDirectory, workspaces: [repoWorkspace] }, laterDirectory: { ...emptyDirectory, agents: [found], workspaces: [repoWorkspace] } })
      const { restoredAgent } = await opener.import({ provider: Provider.Codex, sessionId: CODEX_ID, placement: { kind: PlacementChoiceKind.Workspace, workspaceId: 'wks_repo' }, port: paseo })
      return { restoredAgent, renames: events.filter((event) => event.startsWith('renameAgent')) }
    }

    expect([
      await settle(new ImportTimeoutError(20_000), { title: 'hello from the fixture', createdAt: '2026-12-14T10:00:03.000Z' }),
      await settle(providerRefused, { title: null, createdAt: '2026-12-14T10:00:03.000Z' }),
      await settle(new ImportTimeoutError(20_000), { title: 'Guardian review', createdAt: '2026-12-14T10:00:03.000Z' }),
      await settle(new ImportTimeoutError(20_000), { title: 'my own name', createdAt: '2026-12-01T00:00:00.000Z' }),
    ]).toEqual([
      { restoredAgent: false, renames: ['renameAgent agent-found Guardian review'] },
      { restoredAgent: false, renames: ['renameAgent agent-found Guardian review'] },
      { restoredAgent: false, renames: [] },
      { restoredAgent: true, renames: [] },
    ])
  })

  test.each<{ provider: Provider; createdAt: string; restoredAgent: boolean; modes: string[] }>([
    { provider: Provider.Codex, createdAt: '2026-12-14T10:00:03.000Z', restoredAgent: false, modes: ['setCodexImportMode agent-found'] },
    { provider: Provider.Codex, createdAt: '2026-12-01T00:00:00.000Z', restoredAgent: true, modes: [] },
    { provider: Provider.Claude, createdAt: '2026-12-14T10:00:03.000Z', restoredAgent: false, modes: [] },
  ])('after a timed-out $provider import, the agent created at $createdAt gets the mode calls $modes', async ({ provider, createdAt, restoredAgent, modes }) => {
    const events: string[] = []
    const session = provider === Provider.Codex ? codexSession() : claudeSession()
    const opener = openerOver({ sessions: [session], importError: new ImportTimeoutError(20_000), events, clock: { now: Date.parse('2026-12-14T10:00:00.000Z') } })
    const found = agent({ id: 'agent-found', provider, sessionId: session.sessionId, workspaceId: 'wks_repo', createdAt })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, workspaces: [repoWorkspace] }, laterDirectory: { ...emptyDirectory, agents: [found], workspaces: [repoWorkspace] } })

    const result = await opener.import({ provider, sessionId: session.sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId: 'wks_repo' }, port: paseo })

    expect({ result, modes: events.filter((event) => event.startsWith('setCodexImportMode')) }).toEqual({
      result: { agentId: 'agent-found', workspaceId: 'wks_repo', createdWorkspace: false, restoredAgent, recovered: RecoveryKind.Present },
      modes,
    })
  })

  test('an import that runs out of time keeps the created workspace, since the daemon may still finish it, and says so', async () => {
    const opener = openerOver({ sessions: [codexSession()], importError: new ImportTimeoutError(20_000) })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, projects: [repoProject] } })

    const attempt = opener.import({ provider: Provider.Codex, sessionId: CODEX_ID, placement: { kind: PlacementChoiceKind.Project, projectId: 'prj_repo' }, port: paseo })

    await expect(attempt).rejects.toThrow('the Paseo daemon did not finish the import within 20 s; workspace wks_created was kept because the import may still finish there')
    await attempt.catch(() => undefined)
    expect(paseo.calls).toEqual(['loadDirectory', 'createWorkspace prj_repo /work/repo', 'loadDirectory'])
  })

  test('a session whose directory is gone gets it recreated before the workspace is created and the session imported', async () => {
    const events: string[] = []
    const plans: RecoveryPlanRequest[] = []
    const worktree: DirectoryRecovery = { kind: RecoveryKind.Worktree, repo: '/work/main', branch: 'feature', root: '/work/repo' }
    const directories = fakeDirectories({ missing: ['/work/repo'], recoveryByPath: { '/work/repo': worktree }, events, plans })
    const opener = openerOver({ sessions: [codexSession()], events, directories })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, workspaces: [workspace({ id: 'wks_main', mainRepoRoot: '/work/main' })], projects: [repoProject] }, onCreateWorkspace: () => events.push('createWorkspace') })

    const result = await opener.import({ provider: Provider.Codex, sessionId: CODEX_ID, placement: { kind: PlacementChoiceKind.Project, projectId: 'prj_repo' }, port: paseo })

    expect({ result, plans, events }).toEqual({
      result: { agentId: 'agent-imported', workspaceId: 'wks_created', createdWorkspace: true, restoredAgent: false, recovered: RecoveryKind.Worktree },
      plans: [{ path: '/work/repo', hints: { branch: null, worktreeRoot: null, branchRepos: [], registrationRepos: ['/work/repo', '/work/main'] } }],
      events: ['apply worktree /work/repo', 'createWorkspace', 'importSession wks_created', 'renameAgent agent-imported Guardian review'],
    })
  })

  test('a fresh import is renamed to the title the list showed unless Paseo already gave it that title, and a session without a title is left to Paseo', async () => {
    const renames = async (session: ProviderSession, imported: Partial<ImportedAgent>) => {
      const events: string[] = []
      const opener = openerOver({ sessions: [session], events, imported })
      await opener.import({ provider: session.provider, sessionId: session.sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId: 'wks_repo' }, port: fakePaseo({ directory: { ...emptyDirectory, workspaces: [repoWorkspace] } }) })
      return events.filter((event) => event.startsWith('renameAgent'))
    }

    expect([
      await renames(codexSession(), { title: 'hello from the fixture' }),
      await renames(claudeSession({ title: 'Ai summary' }), { title: null }),
      await renames(codexSession(), { title: 'Guardian review' }),
      await renames(codexSession({ title: null }), { title: 'hello from the fixture' }),
    ]).toEqual([['renameAgent agent-imported Guardian review'], ['renameAgent agent-imported Ai summary'], [], []])
  })

  test('an import that brought back an agent Paseo kept from before keeps its title and says it was restored', async () => {
    const events: string[] = []
    const clock = { now: Date.parse('2026-12-14T10:00:00.000Z') }
    const opener = openerOver({ sessions: [codexSession()], events, clock, imported: { id: 'agent-earlier', title: 'my own name', createdAt: '2026-12-01T00:00:00.000Z' } })

    const result = await opener.import({ provider: Provider.Codex, sessionId: CODEX_ID, placement: { kind: PlacementChoiceKind.Workspace, workspaceId: 'wks_repo' }, port: fakePaseo({ directory: { ...emptyDirectory, workspaces: [repoWorkspace] } }) })

    expect({ result, events }).toEqual({
      result: { agentId: 'agent-earlier', workspaceId: 'wks_repo', createdWorkspace: false, restoredAgent: true, recovered: RecoveryKind.Present },
      events: ['importSession wks_repo'],
    })
  })

  test('a failed import into an existing workspace archives nothing', async () => {
    const opener = openerOver({ sessions: [codexSession()], importError: providerRefused })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, workspaces: [repoWorkspace] } })

    const attempt = opener.import({ provider: Provider.Codex, sessionId: CODEX_ID, placement: { kind: PlacementChoiceKind.Workspace, workspaceId: 'wks_repo' }, port: paseo })

    await expect(attempt).rejects.toThrow('import_agent_request failed: provider refused')
    await attempt.catch(() => undefined)
    expect(paseo.calls).toEqual(['loadDirectory', 'loadDirectory'])
  })

  test('a workspace on another directory is refused before anything is created or imported', async () => {
    const imports: ImportRequest[] = []
    const opener = openerOver({ sessions: [codexSession()], imports })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, workspaces: [workspace()] } })

    const attempt = opener.import({ provider: Provider.Codex, sessionId: CODEX_ID, placement: { kind: PlacementChoiceKind.Workspace, workspaceId: 'wks_2ca6a530c77b79c8' }, port: paseo })

    await expect(attempt).rejects.toThrow('Paseo imports a session only into a workspace on its own directory')
    await attempt.catch(() => undefined)
    expect({ imports, calls: paseo.calls }).toEqual({ imports: [], calls: ['loadDirectory'] })
  })

  test('a session already held by an agent is never imported twice', async () => {
    const imports: ImportRequest[] = []
    const opener = openerOver({ sessions: [codexSession()], imports })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, agents: [agent({ id: 'holder', sessionId: CODEX_ID })], workspaces: [repoWorkspace] } })

    const attempt = opener.import({ provider: Provider.Codex, sessionId: CODEX_ID, placement: { kind: PlacementChoiceKind.Workspace, workspaceId: 'wks_repo' }, port: paseo })

    await expect(attempt).rejects.toThrow(`codex session ${CODEX_ID} is already in Paseo as agent holder`)
    await attempt.catch(() => undefined)
    expect(imports).toEqual([])
  })
})

describe('unarchive', () => {
  const activeWorkspace = workspace({ id: 'wks_active', directory: dir('/work/active'), projectId: 'prj_repo', branch: 'feat', mainRepoRoot: '/work/main', worktreeRoot: '/work/active' })

  test('reloads an archived agent and leaves a live agent alone, so a running turn is never interrupted', async () => {
    const opener = openerOver({ sessions: [] })
    const agents = [agent({ id: 'archived', archived: true, workspaceId: 'wks_active' }), agent({ id: 'live', workspaceId: 'wks_active' })]
    const paseo = fakePaseo({ directory: { ...emptyDirectory, agents, workspaces: [activeWorkspace] }, archivedById: { archived: true, live: false } })

    const results = [await opener.unarchive({ agentId: 'archived', port: paseo }), await opener.unarchive({ agentId: 'live', port: paseo })]

    expect({ results, calls: paseo.calls }).toEqual({
      results: [
        { agentId: 'archived', unarchived: true, restoredWorkspace: false, recovered: RecoveryKind.Present, paseoRestoreError: null },
        { agentId: 'live', unarchived: false, restoredWorkspace: false, recovered: RecoveryKind.Present, paseoRestoreError: null },
      ],
      calls: ['loadDirectory', 'reloadAgent archived', 'loadDirectory'],
    })
  })

  test('an agent in an archived workspace gets the workspace restored first, and is reloaded only when the restore left it archived', async () => {
    const events: string[] = []
    const opener = openerOver({ sessions: [], events, directories: fakeDirectories({ events }) })
    const agents = [agent({ id: 'swept', workspaceArchived: true, workspaceId: 'wks_swept', cwd: '/work/swept' }), agent({ id: 'earlier', archived: true, workspaceArchived: true, workspaceId: 'wks_old', cwd: '/work/old' })]
    const paseo = fakePaseo({ directory: { ...emptyDirectory, agents }, archivedById: { swept: false, earlier: true } })

    const results = [await opener.unarchive({ agentId: 'swept', port: paseo }), await opener.unarchive({ agentId: 'earlier', port: paseo })]

    expect({ results, events, calls: paseo.calls }).toEqual({
      results: [
        { agentId: 'swept', unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.Present, paseoRestoreError: null },
        { agentId: 'earlier', unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.Present, paseoRestoreError: null },
      ],
      events: ['apply present /work/swept', 'restoreWorkspace wks_swept', 'apply present /work/old', 'restoreWorkspace wks_old'],
      calls: ['loadDirectory', 'loadDirectory', 'reloadAgent earlier'],
    })
  })

  test('a missing directory of an archived workspace is recreated from the branch and project Paseo recorded, before the workspace is restored', async () => {
    const events: string[] = []
    const plans: RecoveryPlanRequest[] = []
    const worktree: DirectoryRecovery = { kind: RecoveryKind.Worktree, repo: '/work/repo', branch: 'feature', root: '/work/gone' }
    const directories = fakeDirectories({ missing: ['/work/gone'], recoveryByPath: { '/work/gone': worktree }, events, plans })
    const opener = openerOver({ sessions: [], events, directories, archivedWorkspaces: { wks_gone: { projectId: 'prj_repo', branch: 'feature' } } })
    const gone = agent({ id: 'gone', archived: true, workspaceArchived: true, workspaceId: 'wks_gone', cwd: '/work/gone', branch: null, worktreeRoot: '/work/gone' })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, agents: [gone], workspaces: [repoWorkspace], projects: [repoProject] }, archivedById: { gone: true } })

    const result = await opener.unarchive({ agentId: 'gone', port: paseo })

    expect({ result, plans, events, calls: paseo.calls }).toEqual({
      result: { agentId: 'gone', unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.Worktree, paseoRestoreError: null },
      plans: [{ path: '/work/gone', hints: { branch: 'feature', worktreeRoot: '/work/gone', branchRepos: ['/work/repo'], registrationRepos: ['/work/repo'] } }],
      events: ['apply worktree /work/gone', 'restoreWorkspace wks_gone'],
      calls: ['loadDirectory', 'reloadAgent gone'],
    })
  })

  const nested = '/paseo/worktrees/x/app'
  const treeRoot = '/paseo/worktrees/x'
  const selectedMissing = new Error('Selected project directory is missing from the recreated worktree: /paseo/worktrees/x/app')

  interface InTreeInput {
    restore?: PaseoWorktreeRestore
    worktreeRoot?: string | null
    missing?: string[]
    restorableByRepo?: Record<string, string[]>
    originUnreachableByRepo?: Record<string, string[]>
    restoreErrors?: (Error | null)[]
    archivedAfterRestore?: (boolean | Error)[]
    applyErrors?: Partial<Record<RecoveryKind, Error>>
  }

  function inTreeOpener({ restore = { branch: 'feature' }, worktreeRoot = treeRoot, missing = [nested, treeRoot], restorableByRepo = { '/work/main': ['feature'] }, originUnreachableByRepo = {}, restoreErrors = [], archivedAfterRestore = [], applyErrors = {} }: InTreeInput = {}) {
    const events: string[] = []
    const plans: RecoveryPlanRequest[] = []
    const fallback: DirectoryRecovery = { kind: RecoveryKind.Worktree, repo: '/work/main', branch: 'feature', root: treeRoot }
    const directories = fakeDirectories({ missing, recoveryByPath: { [nested]: fallback }, restorableByRepo, originUnreachableByRepo, applyErrors, events, plans })
    const opener = openerOver({ sessions: [], events, directories, restoreErrors, archivedAfterRestore, archivedWorkspaces: { wks_tree: { projectId: 'prj_repo', branch: 'feature' } }, worktreeRestores: { wks_tree: restore } })
    const inTree = agent({ id: 'in-tree', workspaceArchived: true, workspaceId: 'wks_tree', cwd: nested, mainRepoRoot: '/work/main', worktreeRoot })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, agents: [inTree], projects: [repoProject] }, archivedById: { 'in-tree': true } })
    return { opener, paseo, events, plans }
  }

  test('a missing worktree of an archived Paseo worktree workspace is left to Paseo restore when it can recreate it: on its branch, or from the commit or base it recorded', async () => {
    const restoreOf = async (restore: PaseoWorktreeRestore) => {
      const { opener, paseo, events, plans } = inTreeOpener({ restore })
      const plan = await opener.unarchivePlan({ agentId: 'in-tree', port: paseo })
      const result = await opener.unarchive({ agentId: 'in-tree', port: paseo })
      return { plan: plan.recovery, result, plans: plans.length, events }
    }
    const restored = { agentId: 'in-tree', unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.PaseoWorktree, paseoRestoreError: null }

    expect([await restoreOf({ branch: 'feature' }), await restoreOf({ branch: null })]).toEqual([
      { plan: { kind: RecoveryKind.PaseoWorktree, branch: 'feature', originUnreachable: false }, result: restored, plans: 0, events: [`apply paseo-worktree ${nested}`, 'restoreWorkspace wks_tree'] },
      { plan: { kind: RecoveryKind.PaseoWorktree, branch: null, originUnreachable: false }, result: restored, plans: 0, events: [`apply paseo-worktree ${nested}`, 'restoreWorkspace wks_tree'] },
    ])
  })

  test('the plugin plans the directory itself unless the worktree root Paseo recorded is gone too or was never recorded, and the branch passes the checks of the repo Paseo restores from', async () => {
    const plannedWith = async (input: InTreeInput) => {
      const { opener, paseo } = inTreeOpener(input)
      return (await opener.unarchivePlan({ agentId: 'in-tree', port: paseo })).recovery.kind
    }

    expect({
      eligible: await plannedWith({}),
      rootStillThere: await plannedWith({ missing: [nested] }),
      rootUnknown: await plannedWith({ worktreeRoot: null }),
      branchOnlyInProjectRoot: await plannedWith({ restorableByRepo: { '/work/repo': ['feature'] } }),
      commitRestoreWithRootThere: await plannedWith({ restore: { branch: null }, missing: [nested] }),
    }).toEqual({
      eligible: RecoveryKind.PaseoWorktree,
      rootStillThere: RecoveryKind.Worktree,
      rootUnknown: RecoveryKind.PaseoWorktree,
      branchOnlyInProjectRoot: RecoveryKind.Worktree,
      commitRestoreWithRootThere: RecoveryKind.Worktree,
    })
  })

  test('a branch Paseo can only try to fetch from an origin that cannot be reached is planned as such, and a refused fetch ends in the directory the plugin plans, with the reason', async () => {
    const unknownBranch = new Error('Unknown branch: feature')
    const { opener, paseo, events } = inTreeOpener({ restorableByRepo: {}, originUnreachableByRepo: { '/work/main': ['feature'] }, restoreErrors: [unknownBranch] })

    const plan = await opener.unarchivePlan({ agentId: 'in-tree', port: paseo })
    const result = await opener.unarchive({ agentId: 'in-tree', port: paseo })

    expect({ plan: plan.recovery, result, events }).toEqual({
      plan: { kind: RecoveryKind.PaseoWorktree, branch: 'feature', originUnreachable: true },
      result: { agentId: 'in-tree', unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.Worktree, paseoRestoreError: unknownBranch.message },
      events: [`apply paseo-worktree ${nested}`, 'restoreWorkspace wks_tree', 'isWorkspaceArchived wks_tree', `undo paseo-worktree ${nested}`, `apply worktree ${nested}`, 'restoreWorkspace wks_tree'],
    })
  })

  test('when Paseo refuses the restore anyway and the workspace is still archived, the plugin recreates the directory itself, restores the workspace again and says why', async () => {
    const { opener, paseo, events } = inTreeOpener({ restoreErrors: [selectedMissing] })

    const result = await opener.unarchive({ agentId: 'in-tree', port: paseo })

    expect({ result, events, calls: paseo.calls }).toEqual({
      result: { agentId: 'in-tree', unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.Worktree, paseoRestoreError: selectedMissing.message },
      events: [`apply paseo-worktree ${nested}`, 'restoreWorkspace wks_tree', 'isWorkspaceArchived wks_tree', `undo paseo-worktree ${nested}`, `apply worktree ${nested}`, 'restoreWorkspace wks_tree'],
      calls: ['loadDirectory', 'reloadAgent in-tree'],
    })
  })

  test('a fallback that fails leaves nothing behind: a recreated directory is removed when the second restore fails with the workspace still archived, and both failures are reported', async () => {
    const second = inTreeOpener({ restoreErrors: [selectedMissing, new Error('workspace is busy')] })
    const recreate = inTreeOpener({ restoreErrors: [selectedMissing], applyErrors: { [RecoveryKind.Worktree]: new Error('git worktree add failed') } })

    const outcomes = await Promise.all(
      [second, recreate].map(({ opener, paseo }) =>
        opener.unarchive({ agentId: 'in-tree', port: paseo }).then(
          () => 'resolved',
          (error: Error) => error.message,
        ),
      ),
    )

    expect({ outcomes, secondEvents: second.events, recreateEvents: recreate.events, reloaded: [second.paseo.calls, recreate.paseo.calls] }).toEqual({
      outcomes: [
        `Paseo could not restore the worktree (${selectedMissing.message}), and restoring the workspace on the recreated ${nested} failed too: workspace is busy`,
        `Paseo could not restore the worktree (${selectedMissing.message}), and recreating ${nested} failed too: git worktree add failed`,
      ],
      secondEvents: [
        `apply paseo-worktree ${nested}`,
        'restoreWorkspace wks_tree',
        'isWorkspaceArchived wks_tree',
        `undo paseo-worktree ${nested}`,
        `apply worktree ${nested}`,
        'restoreWorkspace wks_tree',
        'isWorkspaceArchived wks_tree',
        `undo worktree ${nested}`,
      ],
      recreateEvents: [`apply paseo-worktree ${nested}`, 'restoreWorkspace wks_tree', 'isWorkspaceArchived wks_tree', `undo paseo-worktree ${nested}`, `apply worktree ${nested}`],
      reloaded: [['loadDirectory'], ['loadDirectory']],
    })
  })

  test('a restore that fails after Paseo already unarchived the workspace counts as restored: nothing is removed, no fallback runs, and the agent is reloaded', async () => {
    const dropped = new Error('connection closed')
    const first = inTreeOpener({ restoreErrors: [dropped], archivedAfterRestore: [false] })
    const second = inTreeOpener({ restoreErrors: [selectedMissing, dropped], archivedAfterRestore: [true, false] })
    const ownFolder = inTreeOpener({ missing: [nested], restoreErrors: [dropped], archivedAfterRestore: [false] })

    const results = [
      await first.opener.unarchive({ agentId: 'in-tree', port: first.paseo }),
      await second.opener.unarchive({ agentId: 'in-tree', port: second.paseo }),
      await ownFolder.opener.unarchive({ agentId: 'in-tree', port: ownFolder.paseo }),
    ]

    expect({ results, events: [first.events, second.events, ownFolder.events], calls: [first.paseo.calls, second.paseo.calls, ownFolder.paseo.calls] }).toEqual({
      results: [
        { agentId: 'in-tree', unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.PaseoWorktree, paseoRestoreError: null },
        { agentId: 'in-tree', unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.Worktree, paseoRestoreError: selectedMissing.message },
        { agentId: 'in-tree', unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.Worktree, paseoRestoreError: null },
      ],
      events: [
        [`apply paseo-worktree ${nested}`, 'restoreWorkspace wks_tree', 'isWorkspaceArchived wks_tree'],
        [`apply paseo-worktree ${nested}`, 'restoreWorkspace wks_tree', 'isWorkspaceArchived wks_tree', `undo paseo-worktree ${nested}`, `apply worktree ${nested}`, 'restoreWorkspace wks_tree', 'isWorkspaceArchived wks_tree'],
        [`apply worktree ${nested}`, 'restoreWorkspace wks_tree', 'isWorkspaceArchived wks_tree'],
      ],
      calls: [
        ['loadDirectory', 'reloadAgent in-tree'],
        ['loadDirectory', 'reloadAgent in-tree'],
        ['loadDirectory', 'reloadAgent in-tree'],
      ],
    })
  })

  test('a failed restore of a workspace whose directory the plugin recreated itself removes that directory again while the workspace is still archived, and is reported as is with no second attempt', async () => {
    const outcomeOf = async (input: InTreeInput) => {
      const { opener, paseo, events } = inTreeOpener({ missing: [nested], ...input })
      const outcome = await opener.unarchive({ agentId: 'in-tree', port: paseo }).then(
        () => 'resolved',
        (error: Error) => error.message,
      )
      return { outcome, events }
    }

    expect({
      archived: await outcomeOf({ restoreErrors: [new Error('project not found')] }),
      unreachable: await outcomeOf({ restoreErrors: [new DaemonUnreachableError('Paseo daemon unreachable at ws://127.0.0.1:6767/ws: ECONNREFUSED', { cause: null })] }),
    }).toEqual({
      archived: { outcome: 'project not found', events: [`apply worktree ${nested}`, 'restoreWorkspace wks_tree', 'isWorkspaceArchived wks_tree', `undo worktree ${nested}`] },
      unreachable: { outcome: 'Paseo daemon unreachable at ws://127.0.0.1:6767/ws: ECONNREFUSED', events: [`apply worktree ${nested}`, 'restoreWorkspace wks_tree', `undo worktree ${nested}`] },
    })
  })

  test('when it cannot be told whether Paseo restored the workspace, the recreated directory is kept and the error says so', async () => {
    const unknown = new Error('inspect timed out')
    const outcomeOf = async (input: InTreeInput) => {
      const { opener, paseo, events } = inTreeOpener(input)
      const outcome = await opener.unarchive({ agentId: 'in-tree', port: paseo }).then(
        () => 'resolved',
        (error: Error) => error.message,
      )
      return { outcome, events }
    }

    expect({
      first: await outcomeOf({ missing: [nested], restoreErrors: [new Error('connection closed')], archivedAfterRestore: [unknown] }),
      second: await outcomeOf({ restoreErrors: [selectedMissing, new Error('connection closed')], archivedAfterRestore: [true, unknown] }),
    }).toEqual({
      first: {
        outcome: `connection closed; ${nested} was kept because Paseo may have restored the workspace on it`,
        events: [`apply worktree ${nested}`, 'restoreWorkspace wks_tree', 'isWorkspaceArchived wks_tree'],
      },
      second: {
        outcome: `Paseo could not restore the worktree (${selectedMissing.message}), and restoring the workspace on the recreated ${nested} failed too: connection closed; ${nested} was kept because Paseo may have restored the workspace on it`,
        events: [`apply paseo-worktree ${nested}`, 'restoreWorkspace wks_tree', 'isWorkspaceArchived wks_tree', `undo paseo-worktree ${nested}`, `apply worktree ${nested}`, 'restoreWorkspace wks_tree', 'isWorkspaceArchived wks_tree'],
      },
    })
  })

  test('a missing directory of an active workspace is planned from that workspace: its directory, branch, main repo and project root', async () => {
    const plans: RecoveryPlanRequest[] = []
    const opener = openerOver({ sessions: [], directories: fakeDirectories({ missing: ['/work/active'], plans }) })
    const archived = agent({ id: 'archived', archived: true, workspaceId: 'wks_active', cwd: '/work/active/sub', branch: 'main', worktreeRoot: '/work/elsewhere' })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, agents: [archived], workspaces: [activeWorkspace], projects: [repoProject] }, archivedById: { archived: true } })

    const result = await opener.unarchive({ agentId: 'archived', port: paseo })

    expect({ result, plans }).toEqual({
      result: { agentId: 'archived', unarchived: true, restoredWorkspace: false, recovered: RecoveryKind.EmptyFolder, paseoRestoreError: null },
      plans: [{ path: '/work/active', hints: { branch: 'feat', worktreeRoot: '/work/active', branchRepos: ['/work/main', '/work/repo'], registrationRepos: ['/work/repo', '/work/main'] } }],
    })
  })

  test('the unarchive plan says which directory is missing and what recreating it does, and changes nothing', async () => {
    const events: string[] = []
    const opener = openerOver({ sessions: [], events, directories: fakeDirectories({ missing: ['/work/active'], events }) })
    const archived = agent({ id: 'archived', archived: true, workspaceId: 'wks_active' })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, agents: [archived], workspaces: [activeWorkspace] }, archivedById: { archived: true } })

    const plan = await opener.unarchivePlan({ agentId: 'archived', port: paseo })

    expect({ plan, events, calls: paseo.calls }).toEqual({
      plan: { agentId: 'archived', directory: '/work/active', workspaceArchived: false, recovery: { kind: RecoveryKind.EmptyFolder } },
      events: [],
      calls: ['loadDirectory'],
    })
  })

  test('an unknown agent is an error', async () => {
    const opener = openerOver({ sessions: [] })

    await expect(opener.unarchive({ agentId: 'missing', port: fakePaseo({ directory: emptyDirectory }) })).rejects.toThrow('no Paseo agent missing')
  })
})

describe('daemonUrlOf', () => {
  function paseoHomeWith(config: object | null): string {
    const home = join(scratch, `home-${Math.random().toString(36).slice(2)}`)
    mkdirSync(home, { recursive: true })
    if (config !== null) writeFileSync(join(home, 'config.json'), JSON.stringify(config))
    return home
  }

  test('takes PASEO_LISTEN first, then daemon.listen from the Paseo config, then the default port', async () => {
    const configured = paseoHomeWith({ daemon: { listen: '127.0.0.1:7000' } })

    expect([
      await daemonUrlOf({ PASEO_LISTEN: '127.0.0.1:7100', PASEO_HOME: configured }),
      await daemonUrlOf({ PASEO_HOME: configured }),
      await daemonUrlOf({ PASEO_HOME: paseoHomeWith(null) }),
      await daemonUrlOf({ PASEO_HOME: paseoHomeWith({ daemon: {} }), PORT: '7200' }),
    ]).toEqual(['ws://127.0.0.1:7100/ws', 'ws://127.0.0.1:7000/ws', 'ws://127.0.0.1:6767/ws', 'ws://127.0.0.1:7200/ws'])
  })

  test('uses the first of several TCP listeners and refuses a Unix socket', async () => {
    expect(await daemonUrlOf({ PASEO_LISTEN: '127.0.0.1:7300, 0.0.0.0:7301' })).toBe('ws://127.0.0.1:7300/ws')
    await expect(daemonUrlOf({ PASEO_LISTEN: '/tmp/paseo.sock' })).rejects.toThrow('the Paseo daemon listens on a Unix socket (/tmp/paseo.sock), session import needs a TCP address')
  })
})

describe('localCredentialOf', () => {
  const TOKEN = 'a'.repeat(43)

  interface CredentialHomeInput {
    listen: string | null
    token: string | null
  }

  function paseoHomeWith({ listen, token }: CredentialHomeInput): string {
    const home = join(scratch, `credential-${Math.random().toString(36).slice(2)}`)
    mkdirSync(home, { recursive: true })
    if (listen !== null) writeFileSync(join(home, 'paseo.pid'), JSON.stringify({ pid: 1, listen }))
    if (token !== null) writeFileSync(join(home, 'local-credential'), `${token}\n`)
    return home
  }

  test('reads the local credential of the running daemon when it listens on the target, loopback names being equal', async () => {
    const home = paseoHomeWith({ listen: '127.0.0.1:6767', token: TOKEN })

    expect([await localCredentialOf({ home, listen: '127.0.0.1:6767' }), await localCredentialOf({ home, listen: 'localhost:6767' })]).toEqual([TOKEN, TOKEN])
  })

  test('gives no credential for another port, a missing lock, a missing or malformed credential', async () => {
    expect([
      await localCredentialOf({ home: paseoHomeWith({ listen: '127.0.0.1:6767', token: TOKEN }), listen: '127.0.0.1:7000' }),
      await localCredentialOf({ home: paseoHomeWith({ listen: null, token: TOKEN }), listen: '127.0.0.1:6767' }),
      await localCredentialOf({ home: paseoHomeWith({ listen: '127.0.0.1:6767', token: null }), listen: '127.0.0.1:6767' }),
      await localCredentialOf({ home: paseoHomeWith({ listen: '127.0.0.1:6767', token: 'short' }), listen: '127.0.0.1:6767' }),
    ]).toEqual([null, null, null, null])
  })
})

describe('importSessionInto', () => {
  test.each<{ provider: Provider; modeError: string | null; modes: string[]; warnings: string[] }>([
    { provider: Provider.Codex, modeError: null, modes: ['agent-1 auto-review'], warnings: [] },
    { provider: Provider.Claude, modeError: null, modes: [], warnings: [] },
    {
      provider: Provider.Codex,
      modeError: 'mode refused',
      modes: ['agent-1 auto-review'],
      warnings: ['imported agent agent-1, but setting its mode failed: mode refused; run: paseo agent mode agent-1 auto-review'],
    },
  ])('a $provider import returns the agent, sets modes $modes and warns $warnings', async ({ provider, modeError, modes, warnings }) => {
    const requested: string[] = []
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
    type Daemon = Parameters<typeof importSessionInto>[0]
    const daemon: Daemon = {
      importAgent: async () => ({ id: 'agent-1', title: 'imported', createdAt: '2026-12-14T09:36:57.177Z' }) as Awaited<ReturnType<Daemon['importAgent']>>,
      setAgentMode: async (agentId, modeId) => {
        requested.push(`${agentId} ${modeId}`)
        if (modeError !== null) throw new Error(modeError)
        return null
      },
    }

    try {
      const imported = await importSessionInto(daemon, { provider, sessionId: CODEX_ID, cwd: '/work/repo', workspaceId: 'wks_repo', timeoutMs: 1000 })

      expect({ imported, requested, warned: warn.mock.calls.flat() }).toEqual({
        imported: { id: 'agent-1', title: 'imported', createdAt: '2026-12-14T09:36:57.177Z' },
        requested: modes,
        warned: warnings,
      })
    } finally {
      warn.mockRestore()
    }
  })
})
