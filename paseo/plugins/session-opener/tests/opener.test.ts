import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { MatchKind, PlacementChoiceKind, Provider, RowKind } from '../shared/contracts'
import { daemonUrlOf, type ImportRequest, ImportTimeoutError, localCredentialOf } from '../server/daemon-import'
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

interface OpenerOverInput {
  sessions: ProviderSession[]
  imports?: ImportRequest[]
  importError?: Error | null
  clock?: { now: number }
}

const IMPORT_DEADLINE_MS = 20_000

function openerOver({ sessions, imports = [], importError = null, clock = { now: 0 } }: OpenerOverInput): SessionOpener {
  return new SessionOpener({
    sessions: sessionSource(sessions),
    connectDaemon: (use) =>
      use({
        importSession: async (request) => {
          imports.push(request)
          if (importError !== null) throw importError
          return 'agent-imported'
        },
      }),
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
        updatedAt: '2026-12-13T15:12:25.981Z',
        matchedBy: MatchKind.Name,
      },
      { kind: RowKind.Workspace, id: 'wks_p', title: 'probe space', directory: null, projectName: 'agent-skills', updatedAt: '2026-12-13T15:12:25.979Z', matchedBy: MatchKind.Name },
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
      },
    ])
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
      session: { provider: Provider.Codex, sessionId: CODEX_ID, title: 'Guardian review', directories: ['/work/repo'] },
      workspaces: [{ id: 'wks_repo', name: 'Repo', projectName: 'repo', directory: '/work/repo' }],
      projects: [
        { id: 'prj_repo', name: 'repo', root: '/work/repo' },
        { id: project.id, name: 'agent-harness', root: '/work/agent-harness' },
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
      result: { agentId: 'agent-imported', workspaceId: 'wks_repo', createdWorkspace: false },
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
      result: { agentId: 'agent-imported', workspaceId: 'wks_created', createdWorkspace: true },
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
    const opener = openerOver({ sessions: [codexSession()], importError: new Error('Request timed out') })
    const late = agent({ id: 'agent-late', sessionId: CODEX_ID, workspaceId: 'wks_created' })
    const paseo = fakePaseo({ directory: { ...emptyDirectory, projects: [repoProject] }, laterDirectory: { ...emptyDirectory, agents: [late], projects: [repoProject] } })

    const result = await opener.import({ provider: Provider.Codex, sessionId: CODEX_ID, placement: { kind: PlacementChoiceKind.Project, projectId: 'prj_repo' }, port: paseo })

    expect({ result, calls: paseo.calls }).toEqual({
      result: { agentId: 'agent-late', workspaceId: 'wks_created', createdWorkspace: true },
      calls: ['loadDirectory', 'createWorkspace prj_repo /work/repo', 'loadDirectory'],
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
  test('reloads an archived agent and leaves a live agent alone, so a running turn is never interrupted', async () => {
    const opener = openerOver({ sessions: [] })
    const paseo = fakePaseo({ directory: emptyDirectory, archivedById: { archived: true, live: false } })

    const results = [await opener.unarchive({ agentId: 'archived', port: paseo }), await opener.unarchive({ agentId: 'live', port: paseo })]

    expect({ results, calls: paseo.calls }).toEqual({
      results: [
        { agentId: 'archived', unarchived: true },
        { agentId: 'live', unarchived: false },
      ],
      calls: ['reloadAgent archived'],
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
