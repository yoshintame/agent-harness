import { describe, expect, test } from 'bun:test'

import { EnterOutcomeKind, enterOutcomeOf, ResultsState, resultsStateOf } from '../client/enter-outcome'
import { MatchKind, type OpenerRow, Provider, RowKind } from '../shared/contracts'

const row: OpenerRow = {
  kind: RowKind.Session,
  id: '0c47b2e1-0000-4000-8000-000000000000',
  provider: Provider.Claude,
  title: 'review notes',
  directory: '/work/repo',
  updatedAt: null,
  matchedBy: MatchKind.Id,
  directoryMissing: false,
}

describe('enterOutcomeOf', () => {
  test('Enter right after typing waits for the search of the typed query instead of opening the previous first row', () => {
    expect(enterOutcomeOf({ enteredQuery: '0c47', typedQuery: '0c47', searchedQuery: 'face', results: ResultsState.Current, row })).toEqual({ kind: EnterOutcomeKind.Wait })
  })

  test('Enter while the typed query is searched but its results are still the previous ones waits', () => {
    expect(enterOutcomeOf({ enteredQuery: '0c47', typedQuery: '0c47', searchedQuery: '0c47', results: ResultsState.Stale, row })).toEqual({ kind: EnterOutcomeKind.Wait })
  })

  test('Enter on current results of the typed query opens the row', () => {
    expect(enterOutcomeOf({ enteredQuery: '0c47', typedQuery: '0c47', searchedQuery: '0c47', results: ResultsState.Current, row })).toEqual({ kind: EnterOutcomeKind.Activate, row })
  })

  test('a waiting Enter is dropped once the user types on, the search fails or nothing matches', () => {
    expect([
      enterOutcomeOf({ enteredQuery: '0c47', typedQuery: '0c47b', searchedQuery: '0c47', results: ResultsState.Current, row }),
      enterOutcomeOf({ enteredQuery: '0c47', typedQuery: '0c47', searchedQuery: '0c47', results: ResultsState.Failed, row }),
      enterOutcomeOf({ enteredQuery: '0c47', typedQuery: '0c47', searchedQuery: '0c47', results: ResultsState.Current, row: undefined }),
    ]).toEqual([{ kind: EnterOutcomeKind.Drop }, { kind: EnterOutcomeKind.Drop }, { kind: EnterOutcomeKind.Drop }])
  })
})

describe('resultsStateOf', () => {
  test('placeholder data from the previous query and a search still loading are stale, loaded data is current even after a failed refetch', () => {
    expect([
      resultsStateOf({ placeholder: true, failed: false, loaded: true }),
      resultsStateOf({ placeholder: false, failed: false, loaded: false }),
      resultsStateOf({ placeholder: false, failed: true, loaded: true }),
      resultsStateOf({ placeholder: false, failed: false, loaded: true }),
      resultsStateOf({ placeholder: false, failed: true, loaded: false }),
    ]).toEqual([ResultsState.Stale, ResultsState.Stale, ResultsState.Current, ResultsState.Current, ResultsState.Failed])
  })
})
