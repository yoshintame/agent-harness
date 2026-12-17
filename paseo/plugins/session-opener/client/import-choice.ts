import { match, P } from 'ts-pattern'

import { type DirectoryRecovery, type PlacementChoice, PlacementChoiceKind, type Placements, ProjectRelation } from '../shared/contracts'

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

export interface ImportDirectoryInput {
  placements: Placements
  placement: PlacementChoice | null
}

export interface ImportDirectory {
  path: string
  recovery: DirectoryRecovery
}

export function importDirectoryOf({ placements, placement }: ImportDirectoryInput): ImportDirectory | null {
  const path = match(placement)
    .with({ kind: PlacementChoiceKind.Workspace }, ({ workspaceId }) => placements.workspaces.find(({ id }) => id === workspaceId)?.directory)
    .with({ kind: PlacementChoiceKind.Project }, ({ projectId }) => placements.projects.find(({ id }) => id === projectId)?.directory)
    .with(null, () => undefined)
    .exhaustive()

  return placements.session.directories.find((directory) => directory.path === path) ?? null
}

export type ProjectOption = Placements['projects'][number]

export function projectOptionLabelOf({ name, relation }: ProjectOption): string {
  return match(relation)
    .with(ProjectRelation.Root, () => `${name}  (this directory)`)
    .with(ProjectRelation.Ancestor, () => `${name}  (contains this directory)`)
    .with(ProjectRelation.Unrelated, () => name)
    .exhaustive()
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
