import { type PluginScreenProps, useRpc } from '@getpaseo/plugin/client'
import { FlatList, Icon } from '@getpaseo/plugin/client/ui'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import { type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, type FlatList as NativeFlatList, Text, type TextInputKeyPressEventData, View } from 'react-native'
import { match, P } from 'ts-pattern'

import { type OpenerRow, type SessionRow, searchRpc } from '../shared/contracts'
import { EnterOutcomeKind, enterOutcomeOf, resultsStateOf } from './enter-outcome'
import { ImportModal } from './import-modal'
import { ResultRow } from './result-row'
import { revealScrollOffsetOf } from './row-reveal'
import { rpcErrorTextOf } from './rpc-error'
import { SearchField } from './search-field'
import { openerStylesOf, ROW_HEIGHT } from './styles'
import { UnarchiveModal } from './unarchive-modal'
import { useDebouncedValue } from './use-debounced-value'
import { OPENER_QUERY_KEY, useOpenerActions } from './use-opener-actions'
import { usePointerHover } from './use-pointer-hover'

const SEARCH_DEBOUNCE_MS = 120

export function OpenerScreen({ theme, layout, navigation, params }: PluginScreenProps) {
  const styles = useMemo(() => openerStylesOf({ theme, compact: layout.compact }), [theme, layout.compact])
  const [query, setQuery] = useState(params.query ?? '')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [importTarget, setImportTarget] = useState<SessionRow | null>(null)
  const [unarchiveTarget, setUnarchiveTarget] = useState<OpenerRow | null>(null)
  const [pendingEnter, setPendingEnter] = useState<string | null>(null)
  const list = useRef<NativeFlatList<OpenerRow>>(null)
  const scrollOffset = useRef(0)
  const viewportHeight = useRef(0)
  const [debouncedQuery, flushQuery] = useDebouncedValue(query, SEARCH_DEBOUNCE_MS)
  const search = useRpc(searchRpc)
  const results = useQuery({
    queryKey: [OPENER_QUERY_KEY, 'search', debouncedQuery],
    queryFn: () => search({ query: debouncedQuery }),
    placeholderData: keepPreviousData,
  })
  const actions = useOpenerActions({ navigation, onImport: setImportTarget, onConfirmUnarchive: setUnarchiveTarget })
  const rows = results.data?.rows ?? []
  const pointerHover = usePointerHover({ rowCount: rows.length, onSelect: setSelectedIndex })
  const selectedRow = rows[Math.min(selectedIndex, rows.length - 1)]
  const resultsState = resultsStateOf({ placeholder: results.isPlaceholderData, failed: results.isError, loaded: results.data !== undefined })

  function settleEnter(enteredQuery: string, row: OpenerRow | undefined) {
    match(enterOutcomeOf({ enteredQuery, typedQuery: query, searchedQuery: debouncedQuery, results: resultsState, row }))
      .with({ kind: EnterOutcomeKind.Activate }, ({ row: chosen }) => {
        setPendingEnter(null)
        actions.activate(chosen)
      })
      .with({ kind: EnterOutcomeKind.Wait }, () => {
        setPendingEnter(enteredQuery)
        flushQuery()
      })
      .with({ kind: EnterOutcomeKind.Drop }, () => setPendingEnter(null))
      .exhaustive()
  }

  useEffect(() => {
    setSelectedIndex(0)
    pointerHover.onResultsChanged()
    scrollListTo(0)
  }, [results.data])

  useEffect(() => {
    if (pendingEnter !== null) settleEnter(pendingEnter, rows[0])
  })

  function scrollListTo(offset: number) {
    scrollOffset.current = offset
    list.current?.scrollToOffset({ offset, animated: false })
  }

  function moveSelection(step: number) {
    if (rows.length === 0) return

    pointerHover.reset()
    const next = Math.max(0, Math.min(rows.length - 1, selectedIndex + step))
    setSelectedIndex(next)

    const offset = revealScrollOffsetOf({ index: next, rowHeight: ROW_HEIGHT, scrollOffset: scrollOffset.current, viewportHeight: viewportHeight.current })
    if (offset !== null) scrollListTo(offset)
  }

  function onKeyPress(event: NativeSyntheticEvent<TextInputKeyPressEventData>) {
    match(event.nativeEvent.key)
      .with('ArrowDown', () => {
        event.preventDefault()
        moveSelection(1)
      })
      .with('ArrowUp', () => {
        event.preventDefault()
        moveSelection(-1)
      })
      .otherwise(() => undefined)
  }

  return (
    <View style={styles.screen}>
      <SearchField
        value={query}
        placeholder="Name, id or prefix, directory, project…"
        accessibilityLabel="Search sessions, agents and workspaces"
        styles={styles}
        theme={theme}
        onChangeText={(text) => {
          pointerHover.reset()
          setQuery(text)
        }}
        onKeyPress={onKeyPress}
        onSubmitEditing={() => settleEnter(query, selectedRow)}
      />

      <View style={styles.status}>
        <Text style={results.error ? styles.errorText : styles.statusText}>{statusTextOf({ results, query: debouncedQuery })}</Text>
        <Text style={styles.statusText}>↑↓ select · ↵ open</Text>
      </View>

      {results.data?.idAndNameMatched ? (
        <View style={styles.notice}>
          <Icon name="TriangleAlert" size={14} color={theme.colors.statusWarning} />
          <Text style={styles.noticeText}>The query is both an id prefix and a name: name matches are listed first, id matches are marked.</Text>
        </View>
      ) : null}

      <View style={styles.list} onPointerMove={pointerHover.onPointerMove}>
        <FlatList
          ref={list}
          style={styles.list}
          contentContainerStyle={styles.listContent}
          data={rows}
          keyExtractor={(row) => `${row.kind}:${row.id}`}
          getItemLayout={(_, index) => ({ index, length: ROW_HEIGHT, offset: index * ROW_HEIGHT })}
          keyboardShouldPersistTaps="handled"
          onLayout={(event: LayoutChangeEvent) => {
            viewportHeight.current = event.nativeEvent.layout.height
          }}
          onScroll={(event: NativeSyntheticEvent<NativeScrollEvent>) => {
            scrollOffset.current = event.nativeEvent.contentOffset.y
          }}
          renderItem={({ item, index }) => (
            <ResultRow
              row={item}
              index={index}
              selected={item === selectedRow}
              markIdMatch={results.data?.idAndNameMatched ?? false}
              unarchiving={actions.unarchivingId === item.id}
              styles={styles}
              theme={theme}
              onActivate={actions.activate}
              onUnarchive={actions.unarchive}
              onHoverIn={pointerHover.onHoverIn}
              onHoverOut={pointerHover.onHoverOut}
            />
          )}
          ListEmptyComponent={
            results.isFetching ? null : (
              <View style={styles.empty}>
                <Icon name="SearchX" size={22} color={theme.colors.foregroundMuted} />
                <Text style={styles.emptyText}>{debouncedQuery.trim() ? `Nothing matches “${debouncedQuery.trim()}”` : 'No recent sessions'}</Text>
              </View>
            )
          }
        />
      </View>

      <ImportModal
        target={importTarget}
        theme={theme}
        styles={styles}
        onClose={() => setImportTarget(null)}
        onImported={(result) => {
          setImportTarget(null)
          actions.finishImport(result)
        }}
      />

      <UnarchiveModal target={unarchiveTarget} theme={theme} styles={styles} onClose={() => setUnarchiveTarget(null)} onConfirm={actions.confirmUnarchive} />
    </View>
  )
}

interface StatusTextInput {
  results: { data?: { rows: OpenerRow[]; total: number; sessionCount: number }; error: Error | null; isPending: boolean }
  query: string
}

function statusTextOf({ results, query }: StatusTextInput): string {
  return match(results)
    .with({ error: P.nonNullable }, ({ error }) => `Search failed: ${rpcErrorTextOf(error)}`)
    .with({ data: P.nonNullable }, ({ data: { rows, total, sessionCount } }) => {
      const scope = `${sessionCount} sessions on disk`
      const found = total > rows.length ? `${rows.length} of ${total} matches` : `${total} ${total === 1 ? 'match' : 'matches'}`
      return `${query.trim() ? found : 'Recent'}  ·  ${scope}`
    })
    .otherwise(() => 'Indexing sessions…')
}
