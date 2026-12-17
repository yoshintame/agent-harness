import { expect } from 'bun:test'

import { MatchKind, PlacementChoiceKind, Provider, RowKind, searchRpc } from '../../shared/contracts'
import { seedHiddenWorkspaceAgent, seedIdAndNameMatch, seedLiveAgents, seedSessionInTwoDirectories, seedSessionWithoutCwd, seedTitledSessions, seedWorkspaceMatches } from './seeds'
import { briefOf, describeE2e, hasRow, importSession, placementsOf, searchSettled } from './suite'

describeE2e('e2e: search', ({ scenario }) => {
  scenario('1. imported Claude and Codex sessions are listed as live agents, never again as sessions', async (paseo) => {
    const { workspaceId, claude, codex } = await seedLiveAgents({ paseo, tag: 'sc01' })

    const { rows } = await searchSettled({ paseo, query: 'sc01', until: (found) => found.every(({ kind }) => kind !== RowKind.Session) })

    expect(rows.map(briefOf).toSorted((left, right) => String(left.kind).localeCompare(String(right.kind)) || String(left.title).localeCompare(String(right.title)))).toEqual([
      { kind: RowKind.LiveAgent, id: claude.agentId, title: 'sc01 claude live', directoryMissing: false, provider: 'claude', workspaceArchived: false, hidden: false },
      { kind: RowKind.LiveAgent, id: codex.agentId, title: 'sc01 codex live', directoryMissing: false, provider: 'codex', workspaceArchived: false, hidden: false },
      { kind: RowKind.Workspace, id: workspaceId, title: 'sc01-repo', directoryMissing: false },
    ])
  })

  scenario('3. an agent in a hidden workspace is marked hidden, left out of the recent list, and the hidden workspace is never offered for import', async (paseo) => {
    const { hiddenWorkspaceId, heldAgentId, freeSessionId: freeId } = await seedHiddenWorkspaceAgent({ paseo, tag: 'sc03' })

    const { rows } = await searchSettled({ paseo, query: 'sc03', until: hasRow(RowKind.Session, freeId) })
    const recent = await paseo.rpc(searchRpc, { query: '' })
    const placements = await placementsOf({ paseo, provider: Provider.Claude, sessionId: freeId })
    const refused = importSession({ paseo, provider: Provider.Claude, sessionId: freeId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId: hiddenWorkspaceId } })

    expect({
      rows: rows.filter(({ kind }) => kind !== RowKind.Workspace).map(briefOf),
      inRecent: recent.rows.some(({ id }) => id === heldAgentId),
      offered: placements.workspaces.map(({ id }) => id).includes(hiddenWorkspaceId),
    }).toEqual({
      rows: [
        { kind: RowKind.LiveAgent, id: heldAgentId, title: 'sc03 hidden agent', directoryMissing: false, provider: 'claude', workspaceArchived: false, hidden: true },
        { kind: RowKind.Session, id: freeId, title: 'sc03 free session', directoryMissing: false, provider: Provider.Claude },
      ],
      inRecent: false,
      offered: false,
    })
    await expect(refused).rejects.toThrow(`workspace ${hiddenWorkspaceId} is a hidden background workspace, a session is imported only into a visible one`)
  })

  scenario('4. a workspace matched by name is listed with no agents or several, and folded into its only agent', async (paseo) => {
    await seedWorkspaceMatches({ paseo, tag: 'sc04' })

    const { rows } = await searchSettled({ paseo, query: 'sc04', until: (found) => found.every(({ kind }) => kind !== RowKind.Session) })

    expect(rows.map(({ kind, title }) => ({ kind, title })).toSorted((left, right) => `${left.kind}${left.title}`.localeCompare(`${right.kind}${right.title}`))).toEqual([
      { kind: RowKind.LiveAgent, title: 'sc04 pair agent a' },
      { kind: RowKind.LiveAgent, title: 'sc04 pair agent b' },
      { kind: RowKind.LiveAgent, title: 'sc04 single agent' },
      { kind: RowKind.Workspace, title: 'sc04-pair' },
      { kind: RowKind.Workspace, title: 'sc04-zero' },
    ])
  })

  scenario('6. a session row is titled by its custom title, else its AI title, else left untitled', async (paseo) => {
    const { ids } = seedTitledSessions({ paseo, tag: 'sc06' })

    const { rows } = await searchSettled({ paseo, query: 'sc06-titles', until: (found) => found.length === 3 })

    expect(Object.fromEntries(rows.map(({ id, title }) => [id, title]))).toEqual({ [ids.custom]: 'sc06 custom new', [ids.ai]: 'sc06 ai only', [ids.none]: null })
  })

  scenario('7. a session that records no working directory is listed but cannot be imported', async (paseo) => {
    const { sessionId, workspaceId } = await seedSessionWithoutCwd({ paseo, tag: 'sc07' })

    const { rows } = await searchSettled({ paseo, query: 'sc07 no cwd', until: hasRow(RowKind.Session, sessionId) })
    const placements = await placementsOf({ paseo, provider: Provider.Claude, sessionId })
    const refused = importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })

    expect({ rows: rows.map(briefOf), directories: placements.session.directories, problem: placements.problem }).toEqual({
      rows: [{ kind: RowKind.Session, id: sessionId, title: 'sc07 no cwd', directoryMissing: false, provider: Provider.Claude }],
      directories: [],
      problem: `claude session ${sessionId} records no working directory, Paseo cannot import it`,
    })
    await expect(refused).rejects.toThrow('records no working directory, Paseo cannot import it')
  })

  scenario('8. a hex query that is both an id prefix and part of a name lists the name match first and flags the ambiguity', async (paseo) => {
    const { prefixedId: prefixed, namedId: named } = seedIdAndNameMatch({ paseo, tag: 'sc08', prefix: 'cafe8a0b' })

    const result = await searchSettled({ paseo, query: 'cafe8a0b', until: (rows) => rows.length === 2 })

    expect({ idAndNameMatched: result.idAndNameMatched, rows: result.rows.map(({ id, matchedBy }) => ({ id, matchedBy })) }).toEqual({
      idAndNameMatched: true,
      rows: [
        { id: named, matchedBy: MatchKind.Name },
        { id: prefixed, matchedBy: MatchKind.Id },
      ],
    })
  })

  scenario('17. a session that ran in two directories is one row with both, and imports into a workspace on either', async (paseo) => {
    const { first, second, sessionId, workspaceId } = await seedSessionInTwoDirectories({ paseo, tag: 'sc17' })

    const { rows } = await searchSettled({ paseo, query: 'sc17 two dirs', until: hasRow(RowKind.Session, sessionId) })
    const placements = await placementsOf({ paseo, provider: Provider.Claude, sessionId })
    const imported = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
    const after = await searchSettled({ paseo, query: 'sc17 two dirs', until: hasRow(RowKind.LiveAgent, imported.agentId) })

    expect({
      rows: rows.map(({ kind, directory }) => ({ kind, directory })),
      directories: placements.session.directories.map(({ path }) => path),
      offered: placements.workspaces.map(({ id, directory }) => ({ id, directory })),
      after: after.rows.map(({ kind, id }) => ({ kind, id })),
    }).toEqual({
      rows: [{ kind: RowKind.Session, directory: `${second}, ${first}` }],
      directories: [second, first],
      offered: [{ id: workspaceId, directory: first }],
      after: [{ kind: RowKind.LiveAgent, id: imported.agentId }],
    })
  })
})
