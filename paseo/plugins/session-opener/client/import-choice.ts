import { match, P } from 'ts-pattern'

import { type PlacementChoice, PlacementChoiceKind, type Placements } from '../shared/contracts'

export enum OptionKind {
  Workspace = 'workspace',
  NewWorkspace = 'new-workspace',
}

export type ImportOption = { kind: OptionKind.Workspace; workspaceId: string } | { kind: OptionKind.NewWorkspace }

export interface ImportChoiceInput {
  placements: Placements
  option: ImportOption | null
  projectId: string | null
}

export interface ImportChoice {
  option: ImportOption | null
  projectId: string | null
  placement: PlacementChoice | null
}

export function importChoiceOf({ placements, option, projectId }: ImportChoiceInput): ImportChoice {
  const chosenOption = option ?? defaultOptionOf(placements)
  const chosenProjectId = projectId ?? placements.suggestedProjectId

  return { option: chosenOption, projectId: chosenProjectId, placement: placementOf({ option: chosenOption, projectId: chosenProjectId }) }
}

function defaultOptionOf({ workspaces: [first], suggestedProjectId }: Placements): ImportOption | null {
  return match({ first, suggestedProjectId })
    .with({ first: P.nonNullable }, ({ first: { id } }): ImportOption => ({ kind: OptionKind.Workspace, workspaceId: id }))
    .with({ suggestedProjectId: P.string }, (): ImportOption => ({ kind: OptionKind.NewWorkspace }))
    .otherwise(() => null)
}

interface PlacementOfInput {
  option: ImportOption | null
  projectId: string | null
}

function placementOf({ option, projectId }: PlacementOfInput): PlacementChoice | null {
  return match({ option, projectId })
    .with({ option: { kind: OptionKind.Workspace } }, ({ option: { workspaceId } }): PlacementChoice => ({ kind: PlacementChoiceKind.Workspace, workspaceId }))
    .with({ option: { kind: OptionKind.NewWorkspace }, projectId: P.string }, ({ projectId: chosen }): PlacementChoice => ({ kind: PlacementChoiceKind.Project, projectId: chosen }))
    .otherwise(() => null)
}
