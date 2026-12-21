import { expect } from 'bun:test'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { PlacementChoiceKind, Provider, RecoveryKind, RowKind, unarchivePlanRpc, unarchiveRpc } from '../../shared/contracts'
import {
  commitFile,
  createPaseoWorktree,
  OriginBranch,
  seedArchivedPaseoWorktree,
  seedArchivedPaseoWorktreeOfPushedBranch,
  seedArchivedPaseoWorktreeOfSubdirectoryProject,
  seedCodexSessionInDeletedWorktree,
  seedSessionBelowDeletedWorktree,
  seedSessionInGoneDirectory,
} from './seeds'
import { git, makeRepo, newSessionId, writeClaudeSession } from './session-fixtures'
import { agentStateOf, briefOf, describeE2e, directoryFactsOf, hasRow, importSession, openDirectory, placementsOf, searchSettled, WorkspaceState, workspaceStateOf } from './suite'

describeE2e('e2e: missing directory', ({ scenario }) => {
  scenario('12a. a session whose directory is gone and was no worktree is imported into a recreated empty folder, and the modal is told so', async (paseo) => {
    const { gone, projectId, sessionId } = await seedSessionInGoneDirectory({ paseo, tag: 'sc12a' })

    const { rows } = await searchSettled({ paseo, query: 'sc12a gone dir', until: hasRow(RowKind.Session, sessionId) })
    const placements = await placementsOf({ paseo, provider: Provider.Claude, sessionId })
    const imported = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Project, projectId } })

    expect({
      rows: rows.map(briefOf),
      directories: placements.session.directories,
      suggestedProjectId: placements.suggestedProjectId,
      imported: { createdWorkspace: imported.createdWorkspace, restoredAgent: imported.restoredAgent, recovered: imported.recovered },
      directory: directoryFactsOf(gone),
      agent: await agentStateOf(paseo, imported.agentId),
    }).toEqual({
      rows: [{ kind: RowKind.Session, id: sessionId, title: 'sc12a gone dir', directoryMissing: true, provider: Provider.Claude }],
      directories: [{ path: gone, recovery: { kind: RecoveryKind.EmptyFolder } }],
      suggestedProjectId: projectId,
      imported: { createdWorkspace: true, restoredAgent: false, recovered: RecoveryKind.EmptyFolder },
      directory: { exists: true, entries: [], branch: null },
      agent: { archived: false, title: 'sc12a gone dir', workspaceId: imported.workspaceId, cwd: gone },
    })
  })

  scenario('12b. a session whose deleted worktree is still registered and whose branch lives is imported into the restored worktree', async (paseo) => {
    const { repo, worktree, projectId, sessionId } = await seedCodexSessionInDeletedWorktree({ paseo, tag: 'sc12b' })

    const placements = await placementsOf({ paseo, provider: Provider.Codex, sessionId })
    const imported = await importSession({ paseo, provider: Provider.Codex, sessionId, placement: { kind: PlacementChoiceKind.Project, projectId } })

    expect({
      directories: placements.session.directories,
      recovered: imported.recovered,
      directory: directoryFactsOf(worktree),
      agent: await agentStateOf(paseo, imported.agentId),
    }).toEqual({
      directories: [{ path: worktree, recovery: { kind: RecoveryKind.Worktree, repo, branch: 'sc12b-feature', root: worktree } }],
      recovered: RecoveryKind.Worktree,
      directory: { exists: true, entries: ['.git', 'README.md'], branch: 'sc12b-feature' },
      agent: { archived: false, title: 'sc12b gone worktree', workspaceId: imported.workspaceId, cwd: worktree },
    })
  })

  scenario('12c. a session in a folder below a deleted registered worktree is imported after the whole worktree comes back at its registered root', async (paseo) => {
    const { repo, worktree, cwd, projectId, sessionId } = await seedSessionBelowDeletedWorktree({ paseo, tag: 'sc12c' })

    const placements = await placementsOf({ paseo, provider: Provider.Claude, sessionId })
    const imported = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Project, projectId } })

    expect({
      directories: placements.session.directories,
      projectDirectory: placements.projects.find(({ id }) => id === projectId)?.directory,
      recovered: imported.recovered,
      worktree: directoryFactsOf(worktree),
      directory: directoryFactsOf(cwd),
      agent: await agentStateOf(paseo, imported.agentId),
    }).toEqual({
      directories: [{ path: cwd, recovery: { kind: RecoveryKind.Worktree, repo, branch: 'sc12c-feature', root: worktree } }],
      projectDirectory: cwd,
      recovered: RecoveryKind.Worktree,
      worktree: { exists: true, entries: ['.git', 'README.md', 'packages'], branch: 'sc12c-feature' },
      directory: { exists: true, entries: ['index.md'], branch: null },
      agent: { archived: false, title: 'sc12c nested in gone worktree', workspaceId: imported.workspaceId, cwd },
    })
  })

  scenario('14c. an agent of an archived Paseo worktree of a project rooted below the repo root comes back in that folder of the worktree Paseo recreates at its root', async (paseo) => {
    const { root, cwd, workspaceId, agentId, projectFolder, removedByPaseo } = await seedArchivedPaseoWorktreeOfSubdirectoryProject({ paseo, tag: 'sc14c' })
    const archived = { projectFolder, removedByPaseo }

    const plan = await paseo.rpc(unarchivePlanRpc, { agentId })
    const result = await paseo.rpc(unarchiveRpc, { agentId })

    expect({
      archived,
      plan,
      result,
      root: directoryFactsOf(root),
      directory: directoryFactsOf(cwd),
      doubledFolder: existsSync(join(cwd, 'app')),
      agent: await agentStateOf(paseo, agentId),
      workspace: await workspaceStateOf(paseo, workspaceId),
    }).toEqual({
      archived: { projectFolder: 'app', removedByPaseo: true },
      plan: { agentId, directory: cwd, workspaceArchived: true, recovery: { kind: RecoveryKind.PaseoWorktree, branch: 'sc14c-feature', originUnreachable: false } },
      result: { agentId, unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.PaseoWorktree, paseoRestoreError: null },
      root: { exists: true, entries: ['.git', 'README.md', 'app'], branch: 'sc14c-feature' },
      directory: { exists: true, entries: ['app.md'], branch: null },
      doubledFolder: false,
      agent: { archived: false, title: 'sc14c nested paseo worktree', workspaceId, cwd },
      workspace: WorkspaceState.Active,
    })
  })

  scenario('14d. an agent of a Paseo worktree archived on a detached commit comes back in the worktree Paseo recreates at that commit', async (paseo) => {
    const repo = makeRepo(paseo.layout, 'sc14d-repo')
    const { projectId } = await openDirectory(paseo, repo)
    const { workspaceId, directory: worktree } = await createPaseoWorktree({ paseo, projectId, branch: 'sc14d-feature' })
    commitFile({ checkout: worktree, file: 'detached.md' })
    git(worktree, ['checkout', '-q', '--detach'])
    const commit = git(worktree, ['rev-parse', 'HEAD'])
    const sessionId = newSessionId()
    writeClaudeSession(paseo.layout, { sessionId, cwd: worktree, title: 'sc14d detached paseo worktree' })
    const { agentId } = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
    await paseo.client.archiveWorkspace(workspaceId)
    const removedByPaseo = !directoryFactsOf(worktree).exists

    const plan = await paseo.rpc(unarchivePlanRpc, { agentId })
    const result = await paseo.rpc(unarchiveRpc, { agentId })

    expect({
      removedByPaseo,
      plan,
      result,
      directory: directoryFactsOf(worktree),
      head: directoryFactsOf(worktree).exists ? git(worktree, ['rev-parse', 'HEAD']) : null,
      agent: await agentStateOf(paseo, agentId),
      workspace: await workspaceStateOf(paseo, workspaceId),
    }).toEqual({
      removedByPaseo: true,
      plan: { agentId, directory: worktree, workspaceArchived: true, recovery: { kind: RecoveryKind.PaseoWorktree, branch: null, originUnreachable: false } },
      result: { agentId, unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.PaseoWorktree, paseoRestoreError: null },
      directory: { exists: true, entries: ['.git', 'README.md', 'detached.md'], branch: 'HEAD' },
      head: commit,
      agent: { archived: false, title: 'sc14d detached paseo worktree', workspaceId, cwd: worktree },
      workspace: WorkspaceState.Active,
    })
  })

  scenario('14e. an agent of an archived Paseo worktree whose root is back but whose project folder is gone gets the folder recreated by the plugin, and Paseo only unarchives', async (paseo) => {
    const repo = makeRepo(paseo.layout, 'sc14e-repo')
    commitFile({ checkout: repo, file: 'app/app.md' })
    const { projectId } = await openDirectory(paseo, join(repo, 'app'))
    const { workspaceId, directory: cwd } = await createPaseoWorktree({ paseo, projectId, branch: 'sc14e-feature' })
    const root = git(cwd, ['rev-parse', '--show-toplevel'])
    const sessionId = newSessionId()
    writeClaudeSession(paseo.layout, { sessionId, cwd, title: 'sc14e root back' })
    const { agentId } = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
    await paseo.client.archiveWorkspace(workspaceId)
    git(repo, ['worktree', 'add', '-q', '--detach', root, 'sc14e-feature'])
    rmSync(cwd, { recursive: true, force: true })

    const plan = await paseo.rpc(unarchivePlanRpc, { agentId })
    const result = await paseo.rpc(unarchiveRpc, { agentId })

    expect({ plan, result, root: directoryFactsOf(root), directory: directoryFactsOf(cwd), agent: await agentStateOf(paseo, agentId), workspace: await workspaceStateOf(paseo, workspaceId) }).toEqual({
      plan: { agentId, directory: cwd, workspaceArchived: true, recovery: { kind: RecoveryKind.EmptyFolder } },
      result: { agentId, unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.EmptyFolder, paseoRestoreError: null },
      root: { exists: true, entries: ['.git', 'README.md', 'app'], branch: 'HEAD' },
      directory: { exists: true, entries: [], branch: null },
      agent: { archived: false, title: 'sc14e root back', workspaceId, cwd },
      workspace: WorkspaceState.Active,
    })
  })

  scenario('14f. an agent of an archived Paseo worktree whose branch is now checked out in the main checkout is never handed to Paseo restore, and comes back in an empty folder', async (paseo) => {
    const repo = makeRepo(paseo.layout, 'sc14f-repo')
    const { projectId } = await openDirectory(paseo, repo)
    const { workspaceId, directory: worktree } = await createPaseoWorktree({ paseo, projectId, branch: 'sc14f-feature' })
    const sessionId = newSessionId()
    writeClaudeSession(paseo.layout, { sessionId, cwd: worktree, title: 'sc14f branch in main checkout' })
    const { agentId } = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
    await paseo.client.archiveWorkspace(workspaceId)
    git(repo, ['checkout', '-q', 'sc14f-feature'])

    const plan = await paseo.rpc(unarchivePlanRpc, { agentId })
    const result = await paseo.rpc(unarchiveRpc, { agentId })

    expect({ plan, result, directory: directoryFactsOf(worktree), mainCheckout: git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), agent: await agentStateOf(paseo, agentId), workspace: await workspaceStateOf(paseo, workspaceId) }).toEqual({
      plan: { agentId, directory: worktree, workspaceArchived: true, recovery: { kind: RecoveryKind.EmptyFolder } },
      result: { agentId, unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.EmptyFolder, paseoRestoreError: null },
      directory: { exists: true, entries: [], branch: null },
      mainCheckout: 'sc14f-feature',
      agent: { archived: false, title: 'sc14f branch in main checkout', workspaceId, cwd: worktree },
      workspace: WorkspaceState.Active,
    })
  })

  scenario('14g. when Paseo refuses to restore a worktree whose branch no longer has the project folder, the plugin restores the worktree itself, creates the folder and says why', async (paseo) => {
    const repo = makeRepo(paseo.layout, 'sc14g-repo')
    commitFile({ checkout: repo, file: 'app/app.md' })
    const { projectId } = await openDirectory(paseo, join(repo, 'app'))
    const { workspaceId, directory: cwd } = await createPaseoWorktree({ paseo, projectId, branch: 'sc14g-feature' })
    const root = git(cwd, ['rev-parse', '--show-toplevel'])
    const sessionId = newSessionId()
    writeClaudeSession(paseo.layout, { sessionId, cwd, title: 'sc14g folder gone from branch' })
    const { agentId } = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
    git(root, ['rm', '-rq', 'app'])
    git(root, ['commit', '-q', '-m', 'drop app'])
    await paseo.client.archiveWorkspace(workspaceId)
    const removedByPaseo = !directoryFactsOf(root).exists

    const plan = await paseo.rpc(unarchivePlanRpc, { agentId })
    const result = await paseo.rpc(unarchiveRpc, { agentId })

    expect({
      removedByPaseo,
      plan,
      result: { ...result, paseoRestoreError: result.paseoRestoreError?.replace(cwd, '<cwd>') ?? null },
      root: directoryFactsOf(root),
      directory: directoryFactsOf(cwd),
      agent: await agentStateOf(paseo, agentId),
      workspace: await workspaceStateOf(paseo, workspaceId),
    }).toEqual({
      removedByPaseo: true,
      plan: { agentId, directory: cwd, workspaceArchived: true, recovery: { kind: RecoveryKind.PaseoWorktree, branch: 'sc14g-feature', originUnreachable: false } },
      result: { agentId, unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.Worktree, paseoRestoreError: 'Selected project directory is missing from the recreated worktree: <cwd>' },
      root: { exists: true, entries: ['.git', 'README.md', 'app'], branch: 'sc14g-feature' },
      directory: { exists: true, entries: [], branch: null },
      agent: { archived: false, title: 'sc14g folder gone from branch', workspaceId, cwd },
      workspace: WorkspaceState.Active,
    })
  })

  scenario('14h. an agent of an archived Paseo worktree whose branch was deleted locally but lives on origin and another remote is left to Paseo, which fetches the branch from origin', async (paseo) => {
    const repo = makeRepo(paseo.layout, 'sc14h-repo')
    const { projectId } = await openDirectory(paseo, repo)
    const { workspaceId, directory: worktree } = await createPaseoWorktree({ paseo, projectId, branch: 'sc14h-feature' })
    commitFile({ checkout: worktree, file: 'pushed.md' })
    for (const remote of ['origin', 'mirror']) {
      const bare = join(paseo.layout.work, `sc14h-${remote}.git`)
      git(paseo.layout.work, ['init', '-q', '--bare', bare])
      git(repo, ['remote', 'add', remote, bare])
      git(repo, ['push', '-q', remote, 'sc14h-feature'])
      git(repo, ['fetch', '-q', remote])
    }
    const sessionId = newSessionId()
    writeClaudeSession(paseo.layout, { sessionId, cwd: worktree, title: 'sc14h branch on origin' })
    const { agentId } = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
    await paseo.client.archiveWorkspace(workspaceId)
    git(repo, ['branch', '-D', '-q', 'sc14h-feature'])

    const plan = await paseo.rpc(unarchivePlanRpc, { agentId })
    const result = await paseo.rpc(unarchiveRpc, { agentId })

    expect({ plan, result, directory: directoryFactsOf(worktree), agent: await agentStateOf(paseo, agentId), workspace: await workspaceStateOf(paseo, workspaceId) }).toEqual({
      plan: { agentId, directory: worktree, workspaceArchived: true, recovery: { kind: RecoveryKind.PaseoWorktree, branch: 'sc14h-feature', originUnreachable: false } },
      result: { agentId, unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.PaseoWorktree, paseoRestoreError: null },
      directory: { exists: true, entries: ['.git', 'README.md', 'pushed.md'], branch: 'sc14h-feature' },
      agent: { archived: false, title: 'sc14h branch on origin', workspaceId, cwd: worktree },
      workspace: WorkspaceState.Active,
    })
  })

  scenario('14i. an agent of an archived Paseo worktree whose branch was merged and deleted locally and on origin is planned into an empty folder up front, and Paseo is never asked to fetch it', async (paseo) => {
    const { worktree, workspaceId, agentId } = await seedArchivedPaseoWorktreeOfPushedBranch({ paseo, tag: 'sc14i', origin: OriginBranch.Deleted })

    const plan = await paseo.rpc(unarchivePlanRpc, { agentId })
    const result = await paseo.rpc(unarchiveRpc, { agentId })

    expect({ plan, result, directory: directoryFactsOf(worktree), agent: await agentStateOf(paseo, agentId), workspace: await workspaceStateOf(paseo, workspaceId) }).toEqual({
      plan: { agentId, directory: worktree, workspaceArchived: true, recovery: { kind: RecoveryKind.EmptyFolder } },
      result: { agentId, unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.EmptyFolder, paseoRestoreError: null },
      directory: { exists: true, entries: [], branch: null },
      agent: { archived: false, title: 'sc14i pushed paseo worktree', workspaceId, cwd: worktree },
      workspace: WorkspaceState.Active,
    })
  })

  scenario('14k. an agent of an archived Paseo worktree whose branch was deleted locally and on origin, while stale tracking refs of origin and a second remote remain, is planned into an empty folder after asking origin, and Paseo is never asked to fetch it', async (paseo) => {
    const { repo, worktree, workspaceId, agentId } = await seedArchivedPaseoWorktreeOfPushedBranch({ paseo, tag: 'sc14k', origin: OriginBranch.DeletedButTrackedWithUpstream })
    const trackingRefs = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/remotes/*/sc14k-feature']).split('\n')

    const plan = await paseo.rpc(unarchivePlanRpc, { agentId })
    const result = await paseo.rpc(unarchiveRpc, { agentId })

    expect({ trackingRefs, plan, result, directory: directoryFactsOf(worktree), agent: await agentStateOf(paseo, agentId), workspace: await workspaceStateOf(paseo, workspaceId) }).toEqual({
      trackingRefs: ['refs/remotes/origin/sc14k-feature', 'refs/remotes/upstream/sc14k-feature'],
      plan: { agentId, directory: worktree, workspaceArchived: true, recovery: { kind: RecoveryKind.EmptyFolder } },
      result: { agentId, unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.EmptyFolder, paseoRestoreError: null },
      directory: { exists: true, entries: [], branch: null },
      agent: { archived: false, title: 'sc14k pushed paseo worktree', workspaceId, cwd: worktree },
      workspace: WorkspaceState.Active,
    })
  })

  scenario('14j. when origin cannot be reached to check a branch missing locally, the plan says Paseo will only try to fetch it, and its refusal ends in an empty folder with the reason', async (paseo) => {
    const { worktree, workspaceId, agentId } = await seedArchivedPaseoWorktreeOfPushedBranch({ paseo, tag: 'sc14j', origin: OriginBranch.Unreachable })

    const plan = await paseo.rpc(unarchivePlanRpc, { agentId })
    const result = await paseo.rpc(unarchiveRpc, { agentId })

    expect({ plan, result, directory: directoryFactsOf(worktree), agent: await agentStateOf(paseo, agentId), workspace: await workspaceStateOf(paseo, workspaceId) }).toEqual({
      plan: { agentId, directory: worktree, workspaceArchived: true, recovery: { kind: RecoveryKind.PaseoWorktree, branch: 'sc14j-feature', originUnreachable: true } },
      result: { agentId, unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.EmptyFolder, paseoRestoreError: 'Unknown branch: sc14j-feature' },
      directory: { exists: true, entries: [], branch: null },
      agent: { archived: false, title: 'sc14j pushed paseo worktree', workspaceId, cwd: worktree },
      workspace: WorkspaceState.Active,
    })
  })

  scenario('14b. an agent of an archived Paseo worktree whose branch lives comes back in the worktree Paseo recreates from the branch it recorded', async (paseo) => {
    const { worktree, workspaceId, agentId, removedByPaseo, registered } = await seedArchivedPaseoWorktree({ paseo, tag: 'sc14b', deleteBranch: false })
    const archived = { removedByPaseo, registered }

    const plan = await paseo.rpc(unarchivePlanRpc, { agentId })
    const result = await paseo.rpc(unarchiveRpc, { agentId })

    expect({ archived, plan, result, directory: directoryFactsOf(worktree), agent: await agentStateOf(paseo, agentId), workspace: await workspaceStateOf(paseo, workspaceId) }).toEqual({
      archived: { removedByPaseo: true, registered: false },
      plan: { agentId, directory: worktree, workspaceArchived: true, recovery: { kind: RecoveryKind.PaseoWorktree, branch: 'sc14b-feature', originUnreachable: false } },
      result: { agentId, unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.PaseoWorktree, paseoRestoreError: null },
      directory: { exists: true, entries: ['.git', 'README.md', 'feature.txt'], branch: 'sc14b-feature' },
      agent: { archived: false, title: 'sc14b paseo worktree', workspaceId, cwd: worktree },
      workspace: WorkspaceState.Active,
    })
  })

  scenario('14. an agent of an archived Paseo worktree whose branch was deleted comes back in an empty folder, workspace and agent both live', async (paseo) => {
    const { repo, worktree, workspaceId, agentId, removedByPaseo } = await seedArchivedPaseoWorktree({ paseo, tag: 'sc14', deleteBranch: true })

    const { rows } = await searchSettled({ paseo, query: 'sc14 paseo worktree', until: hasRow(RowKind.ArchivedAgent, agentId) })
    const plan = await paseo.rpc(unarchivePlanRpc, { agentId })
    const result = await paseo.rpc(unarchiveRpc, { agentId })

    expect({
      removedByPaseo,
      rows: rows.map(briefOf),
      plan,
      result,
      directory: directoryFactsOf(worktree),
      registered: git(repo, ['worktree', 'list', '--porcelain']).includes(worktree),
      agent: await agentStateOf(paseo, agentId),
      workspace: await workspaceStateOf(paseo, workspaceId),
    }).toEqual({
      removedByPaseo: true,
      rows: [{ kind: RowKind.ArchivedAgent, id: agentId, title: 'sc14 paseo worktree', directoryMissing: true, provider: 'claude', workspaceArchived: true, hidden: false }],
      plan: { agentId, directory: worktree, workspaceArchived: true, recovery: { kind: RecoveryKind.EmptyFolder } },
      result: { agentId, unarchived: true, restoredWorkspace: true, recovered: RecoveryKind.EmptyFolder, paseoRestoreError: null },
      directory: { exists: true, entries: [], branch: null },
      registered: false,
      agent: { archived: false, title: 'sc14 paseo worktree', workspaceId, cwd: worktree },
      workspace: WorkspaceState.Active,
    })
  })
})
