import type { PluginTheme } from '@getpaseo/plugin'
import { formatDistanceToNowStrict } from 'date-fns'
import { match, P } from 'ts-pattern'

import { type OpenerRow, RowKind } from '../shared/contracts'

type ThemeColor = keyof PluginTheme['colors']

interface KindPresentation {
  label: string
  color: ThemeColor
  hint: string
}

const presentationByKind = {
  [RowKind.LiveAgent]: { label: 'live', color: 'statusSuccess', hint: 'Open' },
  [RowKind.ArchivedAgent]: { label: 'archived', color: 'foregroundMuted', hint: 'View' },
  [RowKind.Workspace]: { label: 'workspace', color: 'accent', hint: 'Open workspace' },
  [RowKind.HiddenWorkspace]: { label: 'hidden workspace', color: 'statusWarning', hint: 'Open workspace' },
  [RowKind.Session]: { label: 'not in Paseo', color: 'statusWarning', hint: 'Import…' },
} as const satisfies Record<RowKind, KindPresentation>

const HOME_PREFIX = /^\/(?:Users|home)\/[^/]+/

export function kindPresentationOf(kind: RowKind): KindPresentation {
  return presentationByKind[kind]
}

export function rowDetailOf(row: OpenerRow): string {
  const placement = match(row)
    .with({ kind: P.union(RowKind.LiveAgent, RowKind.ArchivedAgent) }, (agent) => [agent.projectName, agent.workspaceName, agent.hidden ? 'in a hidden workspace' : null])
    .with({ kind: P.union(RowKind.Workspace, RowKind.HiddenWorkspace) }, (workspace) => [workspace.projectName])
    .with({ kind: RowKind.Session }, () => [])
    .exhaustive()
  const parts = [row.directory?.replace(HOME_PREFIX, '~') ?? null, ...placement, row.updatedAt ? relativeTimeOf(row.updatedAt) : null]

  return parts.filter((part) => part !== null && part !== '').join('  ·  ')
}

export function rowTitleOf(row: OpenerRow): string | null {
  return row.title?.trim() || null
}

function relativeTimeOf(iso: string): string | null {
  const date = new Date(iso)

  return Number.isNaN(date.getTime()) ? null : formatDistanceToNowStrict(date, { addSuffix: true })
}
