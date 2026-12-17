import { describe, expect, test } from 'bun:test'

import { importToastOf, recoveryTextOf, rowWarningsOf, unarchiveToastOf } from '../client/recovery-text'
import { MatchKind, type OpenerRow, Provider, RecoveryKind, RowKind } from '../shared/contracts'

const agentRow: OpenerRow = {
  kind: RowKind.ArchivedAgent,
  id: 'agent-1',
  provider: 'claude',
  title: 'probe',
  directory: '/work/wt',
  projectName: 'repo',
  workspaceName: 'wt',
  hidden: false,
  workspaceArchived: false,
  updatedAt: null,
  matchedBy: MatchKind.Name,
  directoryMissing: false,
}

const sessionRow: OpenerRow = { kind: RowKind.Session, id: 'session-1', provider: Provider.Codex, title: null, directory: '/work/wt', updatedAt: null, matchedBy: MatchKind.Id, directoryMissing: true }

describe('rowWarningsOf', () => {
  test('names a missing directory and an archived workspace, and nothing for a row without either', () => {
    expect([rowWarningsOf(agentRow), rowWarningsOf({ ...agentRow, directoryMissing: true, workspaceArchived: true }), rowWarningsOf(sessionRow)]).toEqual([
      [],
      ['directory missing', 'workspace archived'],
      ['directory missing'],
    ])
  })
})

describe('recoveryTextOf', () => {
  test('says nothing for a present directory, names repo and branch for a worktree, and warns that an empty folder brings no code back', () => {
    expect([
      recoveryTextOf({ path: '/work/wt', recovery: { kind: RecoveryKind.Present } }),
      recoveryTextOf({ path: '/work/wt', recovery: { kind: RecoveryKind.Worktree, repo: '/work/repo', branch: 'feature', root: '/work/wt' } }),
      recoveryTextOf({ path: '/work/wt', recovery: { kind: RecoveryKind.EmptyFolder } }),
    ]).toEqual([
      null,
      '/work/wt no longer exists. It will be restored as a worktree of /work/repo on branch feature.',
      '/work/wt no longer exists and its branch cannot be found. An empty folder will be created there: the history comes back, the code does not.',
    ])
  })

  test('names the worktree root when the directory sits below it, says when Paseo itself restores the worktree, and that it only tries when origin could not be reached', () => {
    expect([
      recoveryTextOf({ path: '/work/wt/packages/api', recovery: { kind: RecoveryKind.Worktree, repo: '/work/repo', branch: 'feature', root: '/work/wt' } }),
      recoveryTextOf({ path: '/paseo/x/app', recovery: { kind: RecoveryKind.PaseoWorktree, branch: 'feature', originUnreachable: false } }),
      recoveryTextOf({ path: '/paseo/x/app', recovery: { kind: RecoveryKind.PaseoWorktree, branch: null, originUnreachable: false } }),
      recoveryTextOf({ path: '/paseo/x/app', recovery: { kind: RecoveryKind.PaseoWorktree, branch: 'feature', originUnreachable: true } }),
    ]).toEqual([
      '/work/wt/packages/api no longer exists. Its worktree /work/wt will be restored from /work/repo on branch feature.',
      '/paseo/x/app no longer exists. Paseo will restore its worktree on branch feature.',
      '/paseo/x/app no longer exists. Paseo will recreate its worktree from the commit or base branch it recorded.',
      '/paseo/x/app no longer exists and branch feature is not in this repository. Paseo will try to fetch it from origin, which could not be reached just now; if the fetch fails, an empty folder will be created there instead: the history comes back, the code does not.',
    ])
  })
})

describe('outcome toasts', () => {
  test('unarchive says whether the workspace came back too and how the directory was recreated', () => {
    expect([
      unarchiveToastOf({ agentId: 'a', unarchived: false, restoredWorkspace: false, recovered: RecoveryKind.Present, paseoRestoreError: null }),
      unarchiveToastOf({ agentId: 'a', unarchived: true, restoredWorkspace: false, recovered: RecoveryKind.Present, paseoRestoreError: null }),
      unarchiveToastOf({ agentId: 'a', unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.EmptyFolder, paseoRestoreError: null }),
      unarchiveToastOf({ agentId: 'a', unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.PaseoWorktree, paseoRestoreError: null }),
      unarchiveToastOf({ agentId: 'a', unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.Worktree, paseoRestoreError: 'Selected project directory is missing' }),
    ]).toEqual([
      'Agent was not archived',
      'Agent unarchived',
      'Workspace and agent unarchived, empty folder created',
      'Workspace and agent unarchived, worktree restored by Paseo',
      'Workspace and agent unarchived, worktree restored. Paseo could not restore the worktree: Selected project directory is missing',
    ])
  })

  test('import says when an earlier agent came back, when a workspace was created and how the directory was recreated', () => {
    const imported = { agentId: 'a', workspaceId: 'w', createdWorkspace: false, restoredAgent: false, recovered: RecoveryKind.Present }

    expect([
      importToastOf(imported),
      importToastOf({ ...imported, createdWorkspace: true, recovered: RecoveryKind.Worktree }),
      importToastOf({ ...imported, createdWorkspace: true, restoredAgent: true }),
    ]).toEqual(['Session imported', 'Session imported into a new workspace, worktree restored', 'Earlier agent restored'])
  })
})
