import { describe, expect, test } from 'bun:test'

import { importChoiceOf, importDirectoryOf, OptionKind, projectOptionLabelOf } from '../client/import-choice'
import { PlacementChoiceKind, type Placements, ProjectRelation, Provider, RecoveryKind } from '../shared/contracts'

function placements(overrides: Partial<Placements> = {}): Placements {
  return {
    session: { provider: Provider.Codex, sessionId: 'session-1', title: null, directories: [{ path: '/work/repo', recovery: { kind: RecoveryKind.Present } }] },
    workspaces: [],
    projects: [
      { id: 'prj_unrelated', name: 'unrelated', root: '/elsewhere', directory: '/work/repo', relation: ProjectRelation.Unrelated },
      { id: 'prj_work', name: 'work', root: '/work', directory: '/work/repo', relation: ProjectRelation.Ancestor },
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

describe('importDirectoryOf', () => {
  test('is the directory of the chosen placement with only its own recovery, never another directory of the session', () => {
    const gone = { kind: RecoveryKind.Worktree, repo: '/work/repo', branch: 'feature', root: '/work/trees/feature' } as const
    const twoDirectories = placements({
      session: {
        provider: Provider.Codex,
        sessionId: 'session-1',
        title: null,
        directories: [
          { path: '/work/trees/feature', recovery: gone },
          { path: '/work/repo', recovery: { kind: RecoveryKind.Present } },
        ],
      },
      workspaces: [{ id: 'wks_repo', name: 'Repo', projectName: 'repo', directory: '/work/repo' }],
      projects: [
        { id: 'prj_work', name: 'work', root: '/work', directory: '/work/repo', relation: ProjectRelation.Ancestor },
        { id: 'prj_trees', name: 'trees', root: '/work/trees', directory: '/work/trees/feature', relation: ProjectRelation.Ancestor },
      ],
    })

    expect([
      importDirectoryOf({ placements: twoDirectories, placement: { kind: PlacementChoiceKind.Workspace, workspaceId: 'wks_repo' } }),
      importDirectoryOf({ placements: twoDirectories, placement: { kind: PlacementChoiceKind.Project, projectId: 'prj_work' } }),
      importDirectoryOf({ placements: twoDirectories, placement: { kind: PlacementChoiceKind.Project, projectId: 'prj_trees' } }),
      importDirectoryOf({ placements: twoDirectories, placement: null }),
      importDirectoryOf({ placements: twoDirectories, placement: { kind: PlacementChoiceKind.Workspace, workspaceId: 'wks_unknown' } }),
    ]).toEqual([{ path: '/work/repo', recovery: { kind: RecoveryKind.Present } }, { path: '/work/repo', recovery: { kind: RecoveryKind.Present } }, { path: '/work/trees/feature', recovery: gone }, null, null])
  })
})

describe('projectOptionLabelOf', () => {
  test('a project rooted at the session directory is labelled as this directory, one rooted above it as containing it, any other by its name alone', () => {
    const option = (relation: ProjectRelation) => ({ id: 'prj', name: 'repo', root: '/work/repo', directory: '/work/repo/app', relation })

    expect([projectOptionLabelOf(option(ProjectRelation.Root)), projectOptionLabelOf(option(ProjectRelation.Ancestor)), projectOptionLabelOf(option(ProjectRelation.Unrelated))]).toEqual([
      'repo  (this directory)',
      'repo  (contains this directory)',
      'repo',
    ])
  })
})
