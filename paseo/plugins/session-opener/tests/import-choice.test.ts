import { describe, expect, test } from 'bun:test'

import { importChoiceOf, OptionKind } from '../client/import-choice'
import { PlacementChoiceKind, type Placements, Provider } from '../shared/contracts'

function placements(overrides: Partial<Placements> = {}): Placements {
  return {
    session: { provider: Provider.Codex, sessionId: 'session-1', title: null, directories: ['/work/repo'] },
    workspaces: [],
    projects: [
      { id: 'prj_unrelated', name: 'unrelated', root: '/elsewhere' },
      { id: 'prj_work', name: 'work', root: '/work' },
    ],
    suggestedProjectId: null,
    problem: null,
    ...overrides,
  }
}

describe('importChoiceOf', () => {
  test('with no workspace on the directory and no suggested project nothing is preselected and nothing can be imported', () => {
    expect(importChoiceOf({ placements: placements(), option: null, projectId: null })).toEqual({ option: null, projectId: null, placement: null })
  })

  test('a new workspace chosen without a project cannot be imported until a project is picked', () => {
    expect([
      importChoiceOf({ placements: placements(), option: { kind: OptionKind.NewWorkspace }, projectId: null }).placement,
      importChoiceOf({ placements: placements(), option: { kind: OptionKind.NewWorkspace }, projectId: 'prj_unrelated' }).placement,
    ]).toEqual([null, { kind: PlacementChoiceKind.Project, projectId: 'prj_unrelated' }])
  })

  test('the suggested project preselects a new workspace in it when no workspace is open on the directory', () => {
    expect(importChoiceOf({ placements: placements({ suggestedProjectId: 'prj_work' }), option: null, projectId: null })).toEqual({
      option: { kind: OptionKind.NewWorkspace },
      projectId: 'prj_work',
      placement: { kind: PlacementChoiceKind.Project, projectId: 'prj_work' },
    })
  })

  test('the first workspace on the directory is preselected over a new workspace', () => {
    const withWorkspace = placements({ workspaces: [{ id: 'wks_repo', name: 'Repo', projectName: 'repo', directory: '/work/repo' }], suggestedProjectId: 'prj_work' })

    expect(importChoiceOf({ placements: withWorkspace, option: null, projectId: null })).toEqual({
      option: { kind: OptionKind.Workspace, workspaceId: 'wks_repo' },
      projectId: 'prj_work',
      placement: { kind: PlacementChoiceKind.Workspace, workspaceId: 'wks_repo' },
    })
  })
})
