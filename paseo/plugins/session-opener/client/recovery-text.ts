import { match, P } from 'ts-pattern'

import { type DirectoryRecovery, type ImportResult, type OpenerRow, RecoveryKind, RowKind, type UnarchiveResult } from '../shared/contracts'

export const RESTORE_PREVIOUS_AGENT_NOTE = 'If Paseo still keeps an earlier agent for this session, for example from a removed project, the import brings that agent back instead of creating a new one.'

export function rowWarningsOf(row: OpenerRow): string[] {
  const workspaceArchived = match(row)
    .with({ kind: P.union(RowKind.LiveAgent, RowKind.ArchivedAgent) }, ({ workspaceArchived: archived }) => archived)
    .otherwise(() => false)

  return [row.directoryMissing ? 'directory missing' : null, workspaceArchived ? 'workspace archived' : null].filter((warning) => warning !== null)
}

export interface RecoveryTextInput {
  path: string
  recovery: DirectoryRecovery
}

export function recoveryTextOf({ path, recovery }: RecoveryTextInput): string | null {
  return match(recovery)
    .with({ kind: RecoveryKind.Present }, () => null)
    .with({ kind: RecoveryKind.Worktree, root: path }, ({ repo, branch }) => `${path} no longer exists. It will be restored as a worktree of ${repo} on branch ${branch}.`)
    .with({ kind: RecoveryKind.Worktree }, ({ repo, branch, root }) => `${path} no longer exists. Its worktree ${root} will be restored from ${repo} on branch ${branch}.`)
    .with({ kind: RecoveryKind.PaseoWorktree, branch: P.string, originUnreachable: true }, ({ branch }) => `${path} no longer exists and branch ${branch} is not in this repository. Paseo will try to fetch it from origin, which could not be reached just now; if the fetch fails, an empty folder will be created there instead: the history comes back, the code does not.`)
    .with({ kind: RecoveryKind.PaseoWorktree, branch: P.string }, ({ branch }) => `${path} no longer exists. Paseo will restore its worktree on branch ${branch}.`)
    .with({ kind: RecoveryKind.PaseoWorktree }, () => `${path} no longer exists. Paseo will recreate its worktree from the commit or base branch it recorded.`)
    .with({ kind: RecoveryKind.EmptyFolder }, () => `${path} no longer exists and its branch cannot be found. An empty folder will be created there: the history comes back, the code does not.`)
    .exhaustive()
}

export function unarchiveToastOf({ unarchived, restoredWorkspace, recovered, paseoRestoreError }: UnarchiveResult): string {
  if (!unarchived) return 'Agent was not archived'
  const done = [restoredWorkspace ? 'Workspace and agent unarchived' : 'Agent unarchived', recoveredNoteOf(recovered)].filter((part) => part !== null).join(', ')

  return paseoRestoreError === null ? done : `${done}. Paseo could not restore the worktree: ${paseoRestoreError}`
}

export function importToastOf({ createdWorkspace, restoredAgent, recovered }: ImportResult): string {
  const imported = match({ createdWorkspace, restoredAgent })
    .with({ restoredAgent: true }, () => 'Earlier agent restored')
    .with({ createdWorkspace: true }, () => 'Session imported into a new workspace')
    .otherwise(() => 'Session imported')

  return [imported, recoveredNoteOf(recovered)].filter((part) => part !== null).join(', ')
}

function recoveredNoteOf(recovered: RecoveryKind): string | null {
  return match(recovered)
    .with(RecoveryKind.Present, () => null)
    .with(RecoveryKind.Worktree, () => 'worktree restored')
    .with(RecoveryKind.PaseoWorktree, () => 'worktree restored by Paseo')
    .with(RecoveryKind.EmptyFolder, () => 'empty folder created')
    .exhaustive()
}
