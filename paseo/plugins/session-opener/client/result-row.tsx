import type { PluginTheme } from '@getpaseo/plugin'
import { Icon, ProviderIcon } from '@getpaseo/plugin/client/ui'
import { Pressable, Text, View } from 'react-native'
import { match, P } from 'ts-pattern'

import { MatchKind, type OpenerRow, RowKind } from '../shared/contracts'
import { rowWarningsOf } from './recovery-text'
import { kindPresentationOf, rowDetailOf, rowTitleOf } from './row-presentation'
import type { OpenerStyles } from './styles'

export interface ResultRowProps {
  row: OpenerRow
  index: number
  selected: boolean
  markIdMatch: boolean
  unarchiving: boolean
  styles: OpenerStyles
  theme: PluginTheme
  onActivate: (row: OpenerRow) => void
  onUnarchive: (row: OpenerRow) => void
  onHoverIn: (index: number) => void
  onHoverOut: (index: number) => void
}

export function ResultRow({ row, index, selected, markIdMatch, unarchiving, styles, theme, onActivate, onUnarchive, onHoverIn, onHoverOut }: ResultRowProps) {
  const kind = kindPresentationOf(row.kind)
  const title = rowTitleOf(row)
  const kindColor = theme.colors[kind.color]

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${kind.label}: ${title ?? row.id}`}
      accessibilityState={{ selected }}
      style={[styles.row, selected ? styles.rowSelected : null]}
      onPress={() => onActivate(row)}
      onHoverIn={() => onHoverIn(index)}
      onHoverOut={() => onHoverOut(index)}
    >
      <View style={styles.rowIcon}>
        {match(row)
          .with({ kind: P.union(RowKind.LiveAgent, RowKind.ArchivedAgent, RowKind.Session) }, ({ provider }) => <ProviderIcon provider={provider} size={16} color={theme.colors.foreground} />)
          .with({ kind: RowKind.Workspace }, () => <Icon name="FolderOpen" size={16} color={theme.colors.foreground} />)
          .with({ kind: RowKind.HiddenWorkspace }, () => <Icon name="EyeOff" size={16} color={theme.colors.foreground} />)
          .exhaustive()}
      </View>
      <View style={styles.rowBody}>
        <View style={styles.rowTitleLine}>
          <Text numberOfLines={1} style={[styles.rowTitle, title === null ? styles.rowTitleUntitled : null]}>
            {title ?? `untitled ${row.id.slice(0, 8)}`}
          </Text>
          <View style={[styles.badge, { borderColor: kindColor }]}>
            <Text style={[styles.badgeText, { color: kindColor }]}>{kind.label}</Text>
          </View>
          {rowWarningsOf(row).map((warning) => (
            <View key={warning} style={[styles.badge, { borderColor: theme.colors.statusWarning }]}>
              <Text style={[styles.badgeText, { color: theme.colors.statusWarning }]}>{warning}</Text>
            </View>
          ))}
          {markIdMatch && row.matchedBy === MatchKind.Id ? (
            <View style={[styles.badge, { borderColor: theme.colors.border }]}>
              <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>id match</Text>
            </View>
          ) : null}
        </View>
        <Text numberOfLines={1} style={styles.rowDetail}>
          {rowDetailOf(row)}
        </Text>
      </View>
      {row.kind === RowKind.ArchivedAgent ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Unarchive and open" disabled={unarchiving} style={styles.rowAction} onPress={() => onUnarchive(row)}>
          <Text style={styles.rowActionText}>{unarchiving ? 'Unarchiving…' : 'Unarchive and open'}</Text>
        </Pressable>
      ) : null}
      {selected ? <Text style={styles.rowHint}>{`${kind.hint} ↵`}</Text> : null}
    </Pressable>
  )
}
