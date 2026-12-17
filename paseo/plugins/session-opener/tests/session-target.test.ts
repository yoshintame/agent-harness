import { describe, expect, test } from 'bun:test'

import { type PlacementChoice, PlacementChoiceKind } from '../shared/contracts'
import {
  agentHoldingSession,
  buildTargets,
  importProblemOf,
  MatchTier,
  PlacementKind,
  type PlanImportInput,
  parseIdentifier,
  planImport,
  rankProjects,
  recentTargets,
  selectTargets,
  type Target,
  type TieredTarget,
  TargetKind,
} from '../server/session-target'
import { agent, agentTarget, CLAUDE_ID, CODEX_ID, claudeSession, codexSession, dir, project, sessionTarget, workspace, workspaceTarget } from './fixtures'

function select(raw: string, targets: Target[]) {
  const identifier = parseIdentifier(raw)
  if (identifier === null) throw new Error(`unparsable identifier ${raw}`)
  return selectTargets({ identifier, targets })
}

function tiered(tier: MatchTier, ...targets: Target[]): TieredTarget[] {
  return targets.map((target) => ({ tier, target }))
}

function plan({ session = codexSession(), workspaces = [], projects = [], choice }: Partial<PlanImportInput> & Pick<PlanImportInput, 'choice'>) {
  return planImport({ session, workspaces, projects, choice })
}

function intoWorkspace(workspaceId: string): PlacementChoice {
  return { kind: PlacementChoiceKind.Workspace, workspaceId }
}

function intoProject(projectId: string): PlacementChoice {
  return { kind: PlacementChoiceKind.Project, projectId }
}

describe('parseIdentifier', () => {
  test('a full Claude UUID is an id, lowercased', () => {
    expect(parseIdentifier(' 34935557-955A-45F1-BF19-35536532A5B1 ')).toEqual({
      text: '34935557-955A-45F1-BF19-35536532A5B1',
      idPrefix: '34935557-955a-45f1-bf19-35536532a5b1',
    })
  })

  test('a hex prefix of four characters is an id prefix, three is only a name', () => {
    expect(parseIdentifier('e0f3')).toEqual({ text: 'e0f3', idPrefix: 'e0f3' })
    expect(parseIdentifier('e0f')).toEqual({ text: 'e0f', idPrefix: null })
  })

  test('a workspace id or its prefix is an id', () => {
    expect(parseIdentifier('WKS_2ca6')).toEqual({ text: 'WKS_2ca6', idPrefix: 'wks_2ca6' })
  })

  test('a name with non-hex letters is only a name', () => {
    expect(parseIdentifier('harness-flake')).toEqual({ text: 'harness-flake', idPrefix: null })
    expect(parseIdentifier('Найти телеметрию')).toEqual({ text: 'Найти телеметрию', idPrefix: null })
  })

  test('a name with a percent sign is taken as typed, never URI-decoded', () => {
    expect(parseIdentifier('rollout 50% done')).toEqual({ text: 'rollout 50% done', idPrefix: null })
    expect(parseIdentifier('fix %20 escapes')).toEqual({ text: 'fix %20 escapes', idPrefix: null })
  })

  test('a VSCode deep link yields its session id and drops the prompt', () => {
    expect(parseIdentifier('vscode://anthropic.claude-code/open?session=34935557-955a-45f1-bf19-35536532a5b1&prompt=hi')).toEqual({
      text: '34935557-955a-45f1-bf19-35536532a5b1',
      idPrefix: '34935557-955a-45f1-bf19-35536532a5b1',
    })
  })

  test('Paseo agent and workspace links yield their ids, decoded', () => {
    expect(parseIdentifier('paseo://h/srv_NddjxqCteuTg/agent/e0f3a3f2-8080-4b1b-a012-58ce01525f14')).toEqual({
      text: 'e0f3a3f2-8080-4b1b-a012-58ce01525f14',
      idPrefix: 'e0f3a3f2-8080-4b1b-a012-58ce01525f14',
    })
    expect(parseIdentifier('paseo://h/srv_NddjxqCteuTg/workspace/wks%5F2ca6a530c77b79c8')).toEqual({
      text: 'wks_2ca6a530c77b79c8',
      idPrefix: 'wks_2ca6a530c77b79c8',
    })
  })

  test('a link with a malformed escape keeps the escape as is', () => {
    expect(parseIdentifier('paseo://h/srv_1/agent/abc%E0%A4%A')).toEqual({ text: 'abc%E0%A4%A', idPrefix: null })
  })

  test('a blank identifier is rejected', () => {
    expect(parseIdentifier('   ')).toBeNull()
  })
})

describe('selectTargets', () => {
  test('an exact agent id wins over another agent whose id merely starts with it', () => {
    const exact = agentTarget({ id: 'abcd1234', sessionId: null })
    const longer = agentTarget({ id: 'abcd1234-ffff', sessionId: null })

    expect(select('abcd1234', [longer, exact])).toEqual(tiered(MatchTier.ExactId, exact))
  })

  test('a Paseo agent id prefix finds the agent', () => {
    const wanted = agentTarget()
    const other = agentTarget({ id: 'ffff0000-0000-0000-0000-000000000000', sessionId: null })

    expect(select('E0F3A3', [other, wanted])).toEqual(tiered(MatchTier.IdPrefix, wanted))
  })

  test('a Claude session id prefix finds the agent that carries it', () => {
    const wanted = agentTarget()

    expect(select('34935557-955a', [wanted, agentTarget({ id: 'other', sessionId: 'aaaa' })])).toEqual(tiered(MatchTier.IdPrefix, wanted))
  })

  test('a Claude session id prefix finds a session that is not in Paseo', () => {
    const wanted = sessionTarget(claudeSession())

    expect(select('7c1f0a52-3b8e', [agentTarget(), wanted])).toEqual(tiered(MatchTier.IdPrefix, wanted))
  })

  test('a Codex thread id prefix finds a session that is not in Paseo', () => {
    const wanted = sessionTarget(codexSession())

    expect(select('01a236a8', [agentTarget(), wanted])).toEqual(tiered(MatchTier.IdPrefix, wanted))
  })

  test('a workspace id prefix finds the workspace', () => {
    const wanted = workspaceTarget({ id: 'wks_86deef7693789334', name: 'Other' })

    expect(select('wks_86de', [workspaceTarget(), wanted])).toEqual(tiered(MatchTier.IdPrefix, wanted))
  })

  test('a hex-looking name lists the exact-name hit first and the id-prefix hit after it, never only the id', () => {
    const byId = sessionTarget(codexSession({ title: 'unrelated' }))
    const byName = agentTarget({ id: 'a1', title: '01a2', workspaceId: null })

    expect(select('01a2', [byId, byName])).toEqual([...tiered(MatchTier.ExactName, byName), ...tiered(MatchTier.IdPrefix, byId)])
  })

  test('a hex-looking word lists the best name tier before the id-prefix hits, each group in kind order, and drops field hits', () => {
    const byId = agentTarget({ id: 'added000-0000', title: 'other', sessionId: null, workspaceId: null })
    const byIdSession = sessionTarget(codexSession({ sessionId: 'added111-0000', title: 'other' }))
    const byName = sessionTarget(claudeSession({ title: 'added tests' }))
    const byNameAgent = agentTarget({ id: 'a1', title: 'added docs', workspaceId: null })
    const byField = agentTarget({ id: 'a2', title: 'z', cwd: '/work/added', workspaceId: null })

    expect(select('added', [byField, byIdSession, byName, byId, byNameAgent])).toEqual([
      ...tiered(MatchTier.NameContains, byNameAgent, byName),
      ...tiered(MatchTier.IdPrefix, byId, byIdSession),
    ])
  })

  test('an id prefix that also occurs only in a directory lists the id hits alone, the directory hit is no name match', () => {
    const byId = sessionTarget(claudeSession({ sessionId: '0c47b2e1-0000-4000-8000-000000000000', title: 'review notes' }))
    const byWorktree = agentTarget({ id: 'a1', title: 'ship it', cwd: '/Users/me/.paseo/worktrees/0c47dn5j/repo', workspaceId: null })

    expect(select('0c47', [byWorktree, byId])).toEqual(tiered(MatchTier.IdPrefix, byId))
  })

  test('an exact id is never mixed with name hits', () => {
    const exact = agentTarget({ id: 'cafe', title: 'x', sessionId: null, workspaceId: null })
    const named = agentTarget({ id: 'a1', title: 'cafe', workspaceId: null })

    expect(select('cafe', [named, exact])).toEqual(tiered(MatchTier.ExactId, exact))
  })

  test('an exact name wins over a name that only contains it', () => {
    const exact = agentTarget({ id: 'a1', title: 'Review', workspaceId: null })
    const containing = agentTarget({ id: 'a2', title: 'Review the flake', workspaceId: null })

    expect(select('review', [containing, exact])).toEqual(tiered(MatchTier.ExactName, exact))
  })

  test('a partial name in any word order finds the titled session, case-insensitively', () => {
    const wanted = sessionTarget(claudeSession({ title: '🟢 dotfiles/edge-host-phase1-secrets-first', cwds: [dir('/work/dotfiles')] }))

    expect(select('SECRETS edge-host', [agentTarget(), wanted])).toEqual(tiered(MatchTier.NameContains, wanted))
  })

  test('a name hit beats agents that only match by cwd or project', () => {
    const byName = workspaceTarget({ id: 'wks_1', name: 'agent-skills cleanup' })
    const byProject = agentTarget({ workspaceId: 'wks_other' })

    expect(select('agent-skills', [byProject, byName])).toEqual(tiered(MatchTier.NameContains, byName))
  })

  test('cwd, branch, project and workspace name are searched when no name matches', () => {
    const wanted = agentTarget({ title: 'untitled work', cwd: '/work/clingy-chicken', workspaceId: null })

    expect(select('clingy-chicken', [wanted, agentTarget({ id: 'x', title: 'y', cwd: '/elsewhere', workspaceName: null, projectName: null, branch: null })])).toEqual(tiered(MatchTier.FieldsContain, wanted))
  })

  test('sessions are found by a word of their cwd, Codex as well as Claude', () => {
    const claude = sessionTarget(claudeSession({ cwds: [dir('/work/clingy-chicken')], updatedAt: '2026-12-03T00:00:00.000Z' }))
    const codex = sessionTarget(codexSession({ cwds: [dir('/work/clingy-chicken/codex')] }))

    expect(select('clingy-chicken', [codex, claude])).toEqual(tiered(MatchTier.FieldsContain, claude, codex))
  })

  test('several hits come back ordered: live agents, workspaces, sessions, archived agents; newest first within a kind', () => {
    const archived = agentTarget({ id: 'a-archived', title: 'probe one', archived: true, workspaceId: null, updatedAt: '2026-12-13T00:00:00.000Z' })
    const liveOld = agentTarget({ id: 'a-old', title: 'probe two', workspaceId: null, updatedAt: '2026-01-01T00:00:00.000Z' })
    const liveNew = agentTarget({ id: 'a-new', title: 'probe three', workspaceId: null, updatedAt: '2026-12-01T00:00:00.000Z' })
    const space = workspaceTarget({ id: 'wks_p', name: 'probe space' })
    const provider = sessionTarget(codexSession({ title: 'probe session' }))

    expect(select('probe', [archived, provider, liveOld, space, liveNew])).toEqual(tiered(MatchTier.NameContains, liveNew, liveOld, space, provider, archived))
  })

  test('a workspace named like its only matching agent collapses into that agent', () => {
    const only = agentTarget({ title: 'Harness flake' })

    expect(select('harness flake', [workspaceTarget(), only])).toEqual(tiered(MatchTier.ExactName, only))
  })

  test('a workspace stays a choice when two of its agents match too', () => {
    const first = agentTarget({ id: 'a1', title: 'Harness flake', updatedAt: '2026-12-02T00:00:00.000Z' })
    const second = agentTarget({ id: 'a2', title: 'Harness flake', updatedAt: '2026-12-01T00:00:00.000Z' })
    const space = workspaceTarget()

    expect(select('harness flake', [space, second, first])).toEqual(tiered(MatchTier.ExactName, first, second, space))
  })

  test('a hidden background workspace is still found by its name', () => {
    const hidden = workspaceTarget({ id: 'wks_h', name: 'child review', background: true })

    expect(select('child review', [hidden])).toEqual(tiered(MatchTier.ExactName, hidden))
  })

  test('an id holding the query only in its middle is no id hit', () => {
    expect(select('e0f3a3', [agentTarget({ id: 'ffffe0f3a3f2-8080', sessionId: null })])).toEqual([])
  })

  test('every word of a name query must match, one hit word is not enough', () => {
    expect(select('flake zebra', [agentTarget(), workspaceTarget()])).toEqual([])
  })

  test('nothing matching gives no targets', () => {
    expect(select('zzzz-nothing', [agentTarget(), workspaceTarget(), sessionTarget(codexSession())])).toEqual([])
  })
})

describe('buildTargets', () => {
  test('a provider session already held by any agent, archived or not, is not offered for import', () => {
    const live = agent()
    const archived = agent({ id: 'a2', archived: true, sessionId: '01A236A8-BDB0-7891-824A-BA5B02CEA267' })
    const held = codexSession({ sessionId: live.sessionId ?? '' })
    const fresh = codexSession({ sessionId: 'ffffffff-0000-0000-0000-000000000000' })

    expect(buildTargets({ agents: [live, archived], workspaces: [workspace()], sessions: [held, codexSession(), fresh] })).toEqual([
      { kind: TargetKind.Agent, agent: live },
      { kind: TargetKind.Agent, agent: archived },
      { kind: TargetKind.Workspace, workspace: workspace() },
      { kind: TargetKind.Session, session: fresh },
    ])
  })
})

describe('recentTargets', () => {
  test('lists live agents and sessions newest first, leaving out archived agents, agents of hidden workspaces and workspaces', () => {
    const live = agentTarget({ id: 'live', updatedAt: '2026-12-10T00:00:00.000Z' })
    const archived = agentTarget({ id: 'archived', archived: true, updatedAt: '2026-12-12T00:00:00.000Z' })
    const hidden = agentTarget({ id: 'hidden', hidden: true, updatedAt: '2026-12-12T00:00:00.000Z' })
    const session = sessionTarget(codexSession({ updatedAt: '2026-12-11T00:00:00.000Z' }))
    const older = sessionTarget(claudeSession({ updatedAt: '2026-12-01T00:00:00.000Z' }))

    expect(recentTargets({ targets: [older, live, archived, hidden, workspaceTarget(), session], limit: 2 })).toEqual([session, live])
  })
})

describe('planImport', () => {
  test('a chosen workspace on the session directory is the placement, picked among several', () => {
    const first = workspace({ id: 'wks_a', directory: dir('/work/repo') })
    const second = workspace({ id: 'wks_b', directory: { path: '/work/repo/', canonical: '/work/repo' } })

    expect(plan({ workspaces: [first, workspace(), second], choice: intoWorkspace('wks_b') })).toEqual({ kind: PlacementKind.Existing, workspace: second, cwd: '/work/repo' })
  })

  test('a session that ran in two directories goes into the chosen workspace on the matching one, with that directory as cwd', () => {
    const forked = claudeSession({ cwds: [dir('/work/a'), dir('/work/b')] })
    const onB = workspace({ id: 'wks_b', directory: dir('/work/b') })

    expect(plan({ session: forked, workspaces: [onB], choice: intoWorkspace('wks_b') })).toEqual({ kind: PlacementKind.Existing, workspace: onB, cwd: '/work/b' })
  })

  test('workspace and session directories are compared by their canonical form, the session cwd goes to import as recorded', () => {
    const session = codexSession({ cwds: [{ path: '/link/repo', canonical: '/real/repo' }] })
    const linked = workspace({ id: 'wks_link', directory: { path: '/real/repo', canonical: '/real/repo' } })

    expect(plan({ session, workspaces: [linked], choice: intoWorkspace('wks_link') })).toEqual({ kind: PlacementKind.Existing, workspace: linked, cwd: '/link/repo' })
  })

  test('a hidden background workspace on the session directory is refused', () => {
    const hidden = workspace({ id: 'wks_hidden', directory: dir('/work/repo'), background: true })

    expect(() => plan({ workspaces: [hidden], choice: intoWorkspace('wks_hidden') })).toThrow(
      'workspace wks_hidden is a hidden background workspace, a session is imported only into a visible one',
    )
  })

  test('a chosen workspace on another directory is refused, Paseo imports only into the session directory', () => {
    expect(() => plan({ workspaces: [workspace()], choice: intoWorkspace('wks_2ca6a530c77b79c8') })).toThrow(
      'workspace wks_2ca6a530c77b79c8 is on /work/agent-skills, but the session ran in /work/repo: Paseo imports a session only into a workspace on its own directory',
    )
  })

  test('an unknown chosen workspace is refused', () => {
    expect(() => plan({ workspaces: [workspace()], choice: intoWorkspace('wks_missing') })).toThrow('no active Paseo workspace wks_missing')
  })

  test('a chosen project creates a workspace on the session directory in that project, even when a workspace is open there', () => {
    const projects = [project, { id: 'prj_other', name: 'other', root: dir('/work/other') }]

    expect(plan({ projects, workspaces: [workspace({ directory: dir('/work/repo') })], choice: intoProject(project.id) })).toEqual({ kind: PlacementKind.Create, project, cwd: '/work/repo' })
  })

  test('a new workspace in a project takes the session directory inside that project when the session ran in several', () => {
    const session = claudeSession({ cwds: [dir('/work/elsewhere'), dir('/work/agent-harness/sub')] })

    expect(plan({ session, projects: [project], choice: intoProject(project.id) })).toEqual({ kind: PlacementKind.Create, project, cwd: '/work/agent-harness/sub' })
  })

  test('an unknown project is refused', () => {
    expect(() => plan({ projects: [project], choice: intoProject('prj_missing') })).toThrow('no Paseo project prj_missing')
  })
})

describe('importProblemOf', () => {
  test('a session held by an agent, matched case-insensitively, names that agent', () => {
    const holder = agent({ id: 'holder', sessionId: CODEX_ID.toUpperCase() })

    expect(importProblemOf({ session: codexSession(), agents: [agent(), holder] })).toBe(`codex session ${CODEX_ID} is already in Paseo as agent holder`)
  })

  test('a session whose files record no working directory cannot be imported', () => {
    expect(importProblemOf({ session: claudeSession({ cwds: [] }), agents: [agent()] })).toBe(`claude session ${CLAUDE_ID} records no working directory, Paseo cannot import it`)
  })

  test('a session with a directory that no agent holds has no problem', () => {
    expect(importProblemOf({ session: codexSession(), agents: [agent()] })).toBeNull()
  })

  test('the agent holding a session is found by its provider session id', () => {
    const holder = agent({ id: 'holder', sessionId: CODEX_ID })

    expect([agentHoldingSession({ session: codexSession(), agents: [agent(), holder] }), agentHoldingSession({ session: codexSession(), agents: [agent()] })]).toEqual([holder, null])
  })
})

describe('rankProjects', () => {
  test('the project rooted at the session directory is suggested and listed first, then projects containing it, then the rest by name', () => {
    const exact = { id: 'prj_exact', name: 'zeta', root: dir('/work/repo') }
    const parent = { id: 'prj_parent', name: 'yankee', root: dir('/work') }
    const sibling = { id: 'prj_sibling', name: 'alpha', root: dir('/work/repo-two') }
    const other = { id: 'prj_other', name: 'bravo', root: dir('/elsewhere') }

    expect(rankProjects({ session: codexSession(), projects: [other, parent, sibling, exact] })).toEqual({ projects: [exact, parent, sibling, other], suggested: exact })
  })

  test('the closest project rooted at an ancestor of the session directory is suggested when none is rooted at it', () => {
    const parent = { id: 'prj_parent', name: 'work', root: dir('/work') }
    const sibling = { id: 'prj_sibling', name: 'alpha', root: dir('/work/repo-two') }

    expect(rankProjects({ session: codexSession(), projects: [sibling, parent] })).toEqual({ projects: [parent, sibling], suggested: parent })
  })

  test('no project is suggested when none is rooted at a session directory or above it', () => {
    const sibling = { id: 'prj_sibling', name: 'alpha', root: dir('/work/repo-two') }
    const other = { id: 'prj_other', name: 'bravo', root: dir('/elsewhere') }

    expect(rankProjects({ session: codexSession(), projects: [other, sibling] })).toEqual({ projects: [sibling, other], suggested: null })
  })
})
