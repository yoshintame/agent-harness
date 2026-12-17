import { match, P } from 'ts-pattern'

import type { OpenerRow } from '../shared/contracts'

export enum ResultsState {
  Current = 'current',
  Stale = 'stale',
  Failed = 'failed',
}

export enum EnterOutcomeKind {
  Activate = 'activate',
  Wait = 'wait',
  Drop = 'drop',
}

export type EnterOutcome = { kind: EnterOutcomeKind.Activate; row: OpenerRow } | { kind: EnterOutcomeKind.Wait } | { kind: EnterOutcomeKind.Drop }

export interface EnterOutcomeInput {
  enteredQuery: string
  typedQuery: string
  searchedQuery: string
  results: ResultsState
  row: OpenerRow | undefined
}

export function enterOutcomeOf({ enteredQuery, typedQuery, searchedQuery, results, row }: EnterOutcomeInput): EnterOutcome {
  return match({ editedSince: enteredQuery !== typedQuery, searched: typedQuery === searchedQuery, results, row })
    .with({ editedSince: true }, (): EnterOutcome => ({ kind: EnterOutcomeKind.Drop }))
    .with(P.union({ searched: false }, { results: ResultsState.Stale }), (): EnterOutcome => ({ kind: EnterOutcomeKind.Wait }))
    .with({ results: ResultsState.Current, row: P.nonNullable }, ({ row: selected }): EnterOutcome => ({ kind: EnterOutcomeKind.Activate, row: selected }))
    .otherwise((): EnterOutcome => ({ kind: EnterOutcomeKind.Drop }))
}

export interface ResultsStateInput {
  placeholder: boolean
  failed: boolean
  loaded: boolean
}

export function resultsStateOf({ placeholder, failed, loaded }: ResultsStateInput): ResultsState {
  return match({ placeholder, failed, loaded })
    .with({ placeholder: true }, () => ResultsState.Stale)
    .with({ loaded: true }, () => ResultsState.Current)
    .with({ failed: true }, () => ResultsState.Failed)
    .otherwise(() => ResultsState.Stale)
}
