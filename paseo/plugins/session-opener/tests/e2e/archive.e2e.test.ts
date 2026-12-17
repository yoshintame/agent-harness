import { expect } from 'bun:test'

import { RecoveryKind, RowKind, unarchivePlanRpc, unarchiveRpc } from '../../shared/contracts'
import { seedAgentOfArchivedWorkspace, seedArchivedAgent } from './seeds'
import { agentStateOf, briefOf, describeE2e, hasRow, searchSettled, WorkspaceState, workspaceStateOf } from './suite'

describeE2e('e2e: archive', ({ scenario }) => {
  scenario('2. an archived agent is listed as archived, unarchive brings it back live, and a second unarchive changes nothing', async (paseo) => {
    const { dir, workspaceId, agentId } = await seedArchivedAgent({ paseo, tag: 'sc02' })

    const { rows } = await searchSettled({ paseo, query: 'sc02 archived agent', until: hasRow(RowKind.ArchivedAgent, agentId) })
    const first = await paseo.rpc(unarchiveRpc, { agentId })
    const afterFirst = await agentStateOf(paseo, agentId)
    const second = await paseo.rpc(unarchiveRpc, { agentId })

    expect({ rows: rows.map(briefOf), first, afterFirst, second, workspace: await workspaceStateOf(paseo, workspaceId) }).toEqual({
      rows: [{ kind: RowKind.ArchivedAgent, id: agentId, title: 'sc02 archived agent', directoryMissing: false, provider: 'claude', workspaceArchived: false, hidden: false }],
      first: { agentId, unarchived: true, restoredWorkspace: false, recovered: RecoveryKind.Present, paseoRestoreError: null },
      afterFirst: { archived: false, title: 'sc02 archived agent', workspaceId, cwd: dir },
      second: { agentId, unarchived: false, restoredWorkspace: false, recovered: RecoveryKind.Present, paseoRestoreError: null },
      workspace: WorkspaceState.Active,
    })
  })

  scenario('13. unarchiving an agent of an explicitly archived workspace restores the workspace first, then the agent is live in it', async (paseo) => {
    const { dir, workspaceId, agentId } = await seedAgentOfArchivedWorkspace({ paseo, tag: 'sc13' })

    const { rows } = await searchSettled({ paseo, query: 'sc13 archived workspace', until: hasRow(RowKind.ArchivedAgent, agentId) })
    const plan = await paseo.rpc(unarchivePlanRpc, { agentId })
    const result = await paseo.rpc(unarchiveRpc, { agentId })

    expect({ rows: rows.map(briefOf), plan, result, agent: await agentStateOf(paseo, agentId), workspace: await workspaceStateOf(paseo, workspaceId) }).toEqual({
      rows: [{ kind: RowKind.ArchivedAgent, id: agentId, title: 'sc13 archived workspace', directoryMissing: false, provider: 'claude', workspaceArchived: true, hidden: false }],
      plan: { agentId, directory: dir, workspaceArchived: true, recovery: { kind: RecoveryKind.Present } },
      result: { agentId, unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.Present, paseoRestoreError: null },
      agent: { archived: false, title: 'sc13 archived workspace', workspaceId, cwd: dir },
      workspace: WorkspaceState.Active,
    })
  })
})
