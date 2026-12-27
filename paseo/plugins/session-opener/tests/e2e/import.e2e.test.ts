import { expect } from 'bun:test'

import { PlacementChoiceKind, Provider, RecoveryKind, RowKind } from '../../shared/contracts'
import { seedAgentOfRemovedProject, seedCodexSessionBelowProject } from './seeds'
import { makeDir, newSessionId, writeClaudeSession, writeCodexSession } from './session-fixtures'
import { agentStateOf, describeE2e, hasRow, importSession, openDirectory, placementsOf, searchSettled, WorkspaceState, workspaceStateOf } from './suite'

describeE2e('e2e: import', ({ scenario }) => {
  scenario('5a. a Claude session not in Paseo imports into the workspace already open on its directory and then shows as a live agent', async (paseo) => {
    const dir = makeDir(paseo.layout, 'sc05a-repo')
    const sessionId = newSessionId()
    writeClaudeSession(paseo.layout, { sessionId, cwd: dir, title: 'sc05a claude' })
    const { workspaceId, projectId } = await openDirectory(paseo, dir)
    await searchSettled({ paseo, query: 'sc05a claude', until: hasRow(RowKind.Session, sessionId) })

    const placements = await placementsOf({ paseo, provider: Provider.Claude, sessionId })
    const imported = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
    const { rows } = await searchSettled({ paseo, query: 'sc05a claude', until: hasRow(RowKind.LiveAgent, imported.agentId) })

    expect({
      offered: placements.workspaces.map(({ id }) => id),
      suggestedProjectId: placements.suggestedProjectId,
      directories: placements.session.directories,
      imported: { ...imported, agentId: typeof imported.agentId },
      agent: await agentStateOf(paseo, imported.agentId),
      rows: rows.map(({ kind, id }) => ({ kind, id })),
    }).toEqual({
      offered: [workspaceId],
      suggestedProjectId: projectId,
      directories: [{ path: dir, recovery: { kind: RecoveryKind.Present } }],
      imported: { agentId: 'string', workspaceId, createdWorkspace: false, restoredAgent: false, recovered: RecoveryKind.Present },
      agent: { archived: false, title: 'sc05a claude', workspaceId, cwd: dir },
      rows: [{ kind: RowKind.LiveAgent, id: imported.agentId }],
    })
  })

  scenario('5b. a Codex session in a subdirectory imports into a new workspace created in the project above it', async (paseo) => {
    const { dir, projectId, sessionId } = await seedCodexSessionBelowProject({ paseo, tag: 'sc05b' })
    await searchSettled({ paseo, query: 'sc05b codex', until: hasRow(RowKind.Session, sessionId) })

    const placements = await placementsOf({ paseo, provider: Provider.Codex, sessionId })
    const imported = await importSession({ paseo, provider: Provider.Codex, sessionId, placement: { kind: PlacementChoiceKind.Project, projectId } })
    const { rows } = await searchSettled({ paseo, query: 'sc05b codex', until: hasRow(RowKind.LiveAgent, imported.agentId) })
    const agent = await agentStateOf(paseo, imported.agentId)

    expect({
      offered: placements.workspaces,
      suggestedProjectId: placements.suggestedProjectId,
      createdWorkspace: imported.createdWorkspace,
      agent,
      workspace: await workspaceStateOf(paseo, imported.workspaceId),
      rows: rows.map(({ kind, id }) => ({ kind, id })),
    }).toEqual({
      offered: [],
      suggestedProjectId: projectId,
      createdWorkspace: true,
      agent: { archived: false, title: 'sc05b codex', workspaceId: imported.workspaceId, cwd: dir },
      workspace: WorkspaceState.Active,
      rows: [{ kind: RowKind.LiveAgent, id: imported.agentId }],
    })
  })

  scenario('5c. an imported Codex session is in auto-review mode and stays in it after the daemon restarts', async (paseo) => {
    const dir = makeDir(paseo.layout, 'sc05c-repo')
    const sessionId = newSessionId()
    writeCodexSession(paseo.layout, { sessionId, cwd: dir, title: 'sc05c codex' })
    const { workspaceId } = await openDirectory(paseo, dir)

    const { agentId } = await importSession({ paseo, provider: Provider.Codex, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
    const before = await paseo.client.fetchAgent(agentId)
    await paseo.restart()
    const after = await paseo.client.fetchAgent(agentId)

    expect([before?.agent.currentModeId, after?.agent.currentModeId]).toEqual(['auto-review', 'auto-review'])
  })

  scenario('6. after import the agent carries the title the list showed: Codex thread name and Claude AI title replace the first prompt, no title leaves Paseo its own', async (paseo) => {
    const dir = makeDir(paseo.layout, 'sc06i-repo')
    const ids = { codex: newSessionId(), ai: newSessionId(), custom: newSessionId(), none: newSessionId() }
    writeCodexSession(paseo.layout, { sessionId: ids.codex, cwd: dir, title: 'sc06i codex thread' })
    writeClaudeSession(paseo.layout, { sessionId: ids.ai, cwd: dir, aiTitles: ['sc06i ai title'] })
    writeClaudeSession(paseo.layout, { sessionId: ids.custom, cwd: dir, title: 'sc06i custom title' })
    writeClaudeSession(paseo.layout, { sessionId: ids.none, cwd: dir })
    const { workspaceId } = await openDirectory(paseo, dir)
    const placement = { kind: PlacementChoiceKind.Workspace, workspaceId } as const

    const titles = {
      codex: (await agentStateOf(paseo, (await importSession({ paseo, provider: Provider.Codex, sessionId: ids.codex, placement })).agentId))?.title,
      ai: (await agentStateOf(paseo, (await importSession({ paseo, provider: Provider.Claude, sessionId: ids.ai, placement })).agentId))?.title,
      custom: (await agentStateOf(paseo, (await importSession({ paseo, provider: Provider.Claude, sessionId: ids.custom, placement })).agentId))?.title,
      none: (await agentStateOf(paseo, (await importSession({ paseo, provider: Provider.Claude, sessionId: ids.none, placement })).agentId))?.title,
    }

    expect(titles).toEqual({ codex: 'sc06i codex thread', ai: 'sc06i ai title', custom: 'sc06i custom title', none: 'hi' })
  })

  scenario('9. import refuses a workspace on another directory, a session already in Paseo and a session that is not on disk, creating nothing', async (paseo) => {
    const dir = makeDir(paseo.layout, 'sc09-repo')
    const other = makeDir(paseo.layout, 'sc09-other')
    const sessionId = newSessionId()
    const unknownId = newSessionId()
    writeClaudeSession(paseo.layout, { sessionId, cwd: dir, title: 'sc09 refusals' })
    const { workspaceId } = await openDirectory(paseo, dir)
    const { workspaceId: otherWorkspaceId } = await openDirectory(paseo, other)
    const workspacesBefore = (await paseo.client.fetchWorkspaces({ includeBackground: true })).entries.length

    const otherDirectory = importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId: otherWorkspaceId } })
    await expect(otherDirectory).rejects.toThrow('Paseo imports a session only into a workspace on its own directory')
    const imported = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
    const again = importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
    await expect(again).rejects.toThrow(`claude session ${sessionId} is already in Paseo as agent ${imported.agentId}`)
    const unknown = importSession({ paseo, provider: Provider.Claude, sessionId: unknownId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
    await expect(unknown).rejects.toThrow(`no claude session ${unknownId} on disk`)
    await expect(placementsOf({ paseo, provider: Provider.Claude, sessionId: unknownId })).rejects.toThrow(`no claude session ${unknownId} on disk`)

    const agents = (await paseo.client.fetchAgents({ filter: { includeArchived: true } })).entries.filter(({ agent }) => agent.persistence?.sessionId === sessionId)
    expect({ agents: agents.map(({ agent }) => agent.id), workspaces: (await paseo.client.fetchWorkspaces({ includeBackground: true })).entries.length }).toEqual({
      agents: [imported.agentId],
      workspaces: workspacesBefore,
    })
  })

  scenario('15. after Remove project the session shows as not in Paseo, and importing it brings back the same agent', async (paseo) => {
    const { dir, sessionId, agentId: originalAgentId } = await seedAgentOfRemovedProject({ paseo, tag: 'sc15' })

    const { rows } = await searchSettled({ paseo, query: 'sc15 removed project', until: hasRow(RowKind.Session, sessionId) })
    const reopened = await openDirectory(paseo, dir)
    const restored = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId: reopened.workspaceId } })

    expect({ rows: rows.map(({ kind, id }) => ({ kind, id })), restored, agent: await agentStateOf(paseo, originalAgentId) }).toEqual({
      rows: [{ kind: RowKind.Session, id: sessionId }],
      restored: { agentId: originalAgentId, workspaceId: reopened.workspaceId, createdWorkspace: false, restoredAgent: true, recovered: RecoveryKind.Present },
      agent: { archived: false, title: 'sc15 removed project', workspaceId: reopened.workspaceId, cwd: dir },
    })
  })
})
