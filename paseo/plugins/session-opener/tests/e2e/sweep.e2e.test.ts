import { expect } from 'bun:test'
import { RecoveryKind, RowKind, unarchivePlanRpc, unarchiveRpc } from '../../shared/contracts'
import type { IsolatedPaseo } from './harness'
import { type DeletedWorktreeSeed as DeletedWorktree, seedLiveAgentInDeletedWorktree } from './seeds'
import { agentStateOf, briefOf, describeE2e, directoryFactsOf, hasRow, searchSettled, WorkspaceState, workspaceStateOf } from './suite'

describeE2e('e2e: directory_missing sweep', ({ scenario }) => {
  let deleted: DeletedWorktree | null = null

  function deletedWorktreeWithLiveAgent(paseo: IsolatedPaseo): Promise<DeletedWorktree> {
    return seedLiveAgentInDeletedWorktree({ paseo, tag: 'sc10' })
  }

  scenario('10. a live agent whose worktree was deleted is flagged as missing its directory', async (paseo) => {
    deleted = await deletedWorktreeWithLiveAgent(paseo)
    const { agentId, workspaceId } = deleted

    const { rows } = await searchSettled({ paseo, query: 'sc10 deleted worktree', until: hasRow(RowKind.LiveAgent, agentId) })

    expect({ rows: rows.map(briefOf), workspace: await workspaceStateOf(paseo, workspaceId) }).toEqual({
      rows: [{ kind: RowKind.LiveAgent, id: agentId, title: 'sc10 deleted worktree', directoryMissing: true, provider: 'claude', workspaceArchived: false, hidden: false }],
      workspace: WorkspaceState.Active,
    })
  })

  scenario('11. after the sweep archives its workspace, unarchive leaves Paseo to restore the worktree on its branch with the workspace, and the agent is live', async (paseo) => {
    const { worktree, workspaceId, agentId } = deleted ?? (await deletedWorktreeWithLiveAgent(paseo))
    await paseo.restart()
    const swept = { workspace: await workspaceStateOf(paseo, workspaceId), agent: await agentStateOf(paseo, agentId) }

    const { rows } = await searchSettled({ paseo, query: 'sc10 deleted worktree', until: hasRow(RowKind.ArchivedAgent, agentId) })
    const plan = await paseo.rpc(unarchivePlanRpc, { agentId })
    const result = await paseo.rpc(unarchiveRpc, { agentId })

    expect({
      swept,
      rows: rows.map(briefOf),
      plan,
      result,
      directory: directoryFactsOf(worktree),
      agent: await agentStateOf(paseo, agentId),
      workspace: await workspaceStateOf(paseo, workspaceId),
    }).toEqual({
      swept: { workspace: WorkspaceState.Archived, agent: { archived: false, title: 'sc10 deleted worktree', workspaceId, cwd: worktree } },
      rows: [{ kind: RowKind.ArchivedAgent, id: agentId, title: 'sc10 deleted worktree', directoryMissing: true, provider: 'claude', workspaceArchived: true, hidden: false }],
      plan: { agentId, directory: worktree, workspaceArchived: true, recovery: { kind: RecoveryKind.PaseoWorktree, branch: 'sc10-feature', originUnreachable: false } },
      result: { agentId, unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.PaseoWorktree, paseoRestoreError: null },
      directory: { exists: true, entries: ['.git', 'README.md', 'feature.txt'], branch: 'sc10-feature' },
      agent: { archived: false, title: 'sc10 deleted worktree', workspaceId, cwd: worktree },
      workspace: WorkspaceState.Active,
    })
  }, 180_000)
})
