import { match } from 'ts-pattern'

import { MatchKind, type OpenerRow, RowKind } from '../shared/contracts'
import { MatchTier, pathsOf, type Target, TargetKind } from './session-target'

const matchKindByTier = {
  [MatchTier.ExactId]: MatchKind.Id,
  [MatchTier.IdPrefix]: MatchKind.Id,
  [MatchTier.ExactName]: MatchKind.Name,
  [MatchTier.NameContains]: MatchKind.Name,
  [MatchTier.FieldsContain]: MatchKind.Details,
} as const satisfies Record<MatchTier, MatchKind>

export function matchKindOf(tier: MatchTier): MatchKind {
  return matchKindByTier[tier]
}

export function toOpenerRow(target: Target, matchedBy: MatchKind): OpenerRow {
  return match(target)
    .with({ kind: TargetKind.Agent }, ({ agent }): OpenerRow => ({
      kind: agent.archived ? RowKind.ArchivedAgent : RowKind.LiveAgent,
      id: agent.id,
      provider: agent.provider,
      title: agent.title,
      directory: agent.cwd,
      projectName: agent.projectName,
      workspaceName: agent.workspaceName,
      hidden: agent.hidden,
      updatedAt: agent.updatedAt,
      matchedBy,
    }))
    .with({ kind: TargetKind.Workspace }, ({ workspace }): OpenerRow => ({
      kind: workspace.background ? RowKind.HiddenWorkspace : RowKind.Workspace,
      id: workspace.id,
      title: workspace.name,
      directory: workspace.directory?.path ?? null,
      projectName: workspace.projectName,
      updatedAt: workspace.updatedAt,
      matchedBy,
    }))
    .with({ kind: TargetKind.Session }, ({ session }): OpenerRow => ({
      kind: RowKind.Session,
      id: session.sessionId,
      provider: session.provider,
      title: session.title,
      directory: pathsOf(session.cwds) || null,
      updatedAt: session.updatedAt,
      matchedBy,
    }))
    .exhaustive()
}
