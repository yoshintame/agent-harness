import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { AgentRole } from '../.apm/skills/review-cycle/scripts/agent-role'
import { tryLockFile } from '../.apm/skills/review-cycle/scripts/review-slot'
import { PlacementTimeUp, withPaseoWorkspace } from '../.apm/skills/review-cycle/scripts/paseo-workspace'
import { ReviewerExit } from '../.apm/skills/review-cycle/scripts/reviewer-exit'
import { type FakePlacement, type FakeWorkspaces, fakeWorkspaces, workspaceAt } from './fixtures/fake-paseo-workspaces'

const reviewSlot = resolve(import.meta.dir, '..', '.apm', 'skills', 'review-cycle', 'scripts', 'review-slot.ts')

describe('withPaseoWorkspace', () => {
  const orchestrator = { ownWorkspaceId: 'wks_orchestrator', callerAgentId: 'agent-orchestrator' }
  const standalone = { ownWorkspaceId: null, callerAgentId: null }
  let dir: string
  let lockDir: string
  let repo: string
  let worktreeDir: string
  let otherRepo: string
  let stderr: string[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'paseo-workspace-'))
    lockDir = join(dir, 'locks')
    mkdirSync(lockDir)
    repo = join(dir, 'repo')
    worktreeDir = join(dir, 'wt')
    otherRepo = join(dir, 'other')
    git(['init', '-q', repo])
    commit(repo)
    git(['-C', repo, 'worktree', 'add', '-q', '--detach', worktreeDir])
    git(['init', '-q', otherRepo])
    commit(otherRepo)
    stderr = []
    spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk))
      return true
    })
  })

  afterEach(() => {
    setSystemTime()
    mock.restore()
    rmSync(dir, { recursive: true, force: true })
  })

  function fakeRepo(placement: FakePlacement = {}) {
    return fakeWorkspaces({ projects: [{ projectId: 'prj_main', projectRootPath: repo }], ...placement })
  }

  function bracket(
    fake: FakeWorkspaces,
    caller: { ownWorkspaceId: string | null; callerAgentId: string | null },
    remainingMs = 60_000,
    projectId: string | null = null,
  ) {
    return {
      session: fake.session,
      worktree: worktreeDir,
      projectId,
      lockDir,
      deadline: Date.now() + remainingMs,
      role: AgentRole.Reviewer,
      ...caller,
    }
  }

  function startReviewers(fake: FakeWorkspaces, caller: typeof orchestrator | typeof standalone, count = 1, provider = 'codex/x') {
    return withPaseoWorkspace(bracket(fake, caller), async ({ createAgent }) => {
      const outcomes: string[] = []
      for (let index = 0; index < count; index++) {
        outcomes.push(await createAgent({ config: { provider } }).then(({ id }) => id, (error: Error) => error.message))
      }

      return outcomes
    })
  }

  test('the orchestrator workspace on the reviewed worktree hosts the reviewer even when another workspace there is listed first', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(worktreeDir, 'wks_other'), workspaceAt(worktreeDir, 'wks_orchestrator')] })

    await startReviewers(fake, orchestrator)

    expect([fake.placedIn, fake.workspaceCreates]).toEqual([['wks_orchestrator'], []])
  })

  test('a hidden workspace already on the worktree is reused even when it sits past the first page of the listing', async () => {
    const fillers = Array.from({ length: 250 }, (_, index) => workspaceAt(join(dir, `elsewhere-${index}`), `wks_filler_${index}`))
    fillers.splice(230, 0, { ...workspaceAt(worktreeDir, 'wks_far'), background: true })
    const fake = fakeRepo({ workspaces: [workspaceAt(repo, 'wks_orchestrator'), ...fillers] })

    await startReviewers(fake, orchestrator)

    expect([fake.placedIn, fake.workspaceCreates, fake.archivedWorkspaces]).toEqual([['wks_far'], [], []])
    expect(fake.workspaceListCalls.every(({ includeBackground }) => includeBackground === true)).toBe(true)
  })

  test('without a workspace on the worktree a hidden one is created in the project of the main checkout and kept after hosting a reviewer', async () => {
    const fake = fakeRepo({
      workspaces: [
        { ...workspaceAt(worktreeDir, 'wks_archiving'), archivingAt: '2026-12-13T10:00:00.000Z' },
        workspaceAt(repo, 'wks_orchestrator', 'prj_orchestrator'),
      ],
      projects: [
        { projectId: 'prj_orchestrator', projectRootPath: join(dir, 'elsewhere') },
        { projectId: 'prj_main', projectRootPath: repo },
      ],
    })

    await startReviewers(fake, orchestrator)

    expect(fake.workspaceCreates).toEqual([
      {
        source: { kind: 'directory', path: worktreeDir, projectId: 'prj_main' },
        background: true,
        callerAgentId: 'agent-orchestrator',
      },
    ])
    expect([fake.placedIn, fake.archivedWorkspaces]).toEqual([['wks_created_1'], []])
  })

  test('a workspace on the worktree in another project is never reused; one in the project of the main checkout is, wherever it is listed', async () => {
    const fake = fakeRepo({
      workspaces: [
        workspaceAt(worktreeDir, 'wks_orchestrator', 'prj_worktree'),
        workspaceAt(worktreeDir, 'wks_stray', 'prj_worktree'),
        { ...workspaceAt(worktreeDir, 'wks_hidden'), background: true },
      ],
      projects: [
        { projectId: 'prj_worktree', projectRootPath: worktreeDir },
        { projectId: 'prj_main', projectRootPath: repo },
      ],
    })

    await startReviewers(fake, orchestrator)

    expect([fake.placedIn, fake.workspaceCreates]).toEqual([['wks_hidden'], []])
  })

  test('a workspace on the worktree only in another project leads to one hidden workspace in the project of the main checkout', async () => {
    const fake = fakeRepo({
      workspaces: [workspaceAt(worktreeDir, 'wks_stray', 'prj_worktree')],
      projects: [
        { projectId: 'prj_worktree', projectRootPath: worktreeDir },
        { projectId: 'prj_main', projectRootPath: repo },
      ],
    })

    await startReviewers(fake, standalone)
    await startReviewers(fake, standalone)

    expect(fake.workspaceCreates).toEqual([{ source: { kind: 'directory', path: worktreeDir, projectId: 'prj_main' }, background: true }])
    expect(fake.placedIn).toEqual(['wks_created_1', 'wks_created_1'])
  })

  test('an orchestrator in another repo does not lend its project; the project of the main checkout is used', async () => {
    const fake = fakeRepo({
      workspaces: [workspaceAt(otherRepo, 'wks_orchestrator', 'prj_other')],
      projects: [
        { projectId: 'prj_other', projectRootPath: otherRepo },
        { projectId: 'prj_main', projectRootPath: repo },
      ],
    })

    await startReviewers(fake, orchestrator)

    expect(fake.workspaceCreates.map(({ source }) => source.projectId)).toEqual(['prj_main'])
  })

  test('with no project for the main checkout the placement is refused as a setup error and nothing is created, even with a project on the worktree itself', async () => {
    const fake = fakeRepo({
      workspaces: [workspaceAt(worktreeDir, 'wks_stray', 'prj_worktree')],
      projects: [{ projectId: 'prj_worktree', projectRootPath: worktreeDir }],
    })

    const error = await placeOne(fake)

    expect(error).toBeInstanceOf(ReviewerExit)
    expect((error as ReviewerExit).code).toBe(5)
    expect((error as ReviewerExit).message).toBe(
      `Paseo project choice needed: no Paseo project has the main checkout ${realpathSync(repo)} as its root; add the repository as a project in Paseo or pass --project <id>, no project is created automatically`,
    )
    expect([fake.placedIn, fake.workspaceCreates]).toEqual([[], []])
  })

  test('several projects on the main checkout refuse the placement until one is chosen, and the chosen one is used', async () => {
    const projects = [
      { projectId: 'prj_a', projectRootPath: repo },
      { projectId: 'prj_b', projectRootPath: repo },
    ]
    const fake = fakeRepo({ projects, workspaces: [workspaceAt(worktreeDir, 'wks_in_a', 'prj_a')] })

    const refused = await placeOne(fake)
    const chosen = await withPaseoWorkspace(bracket(fake, standalone, 60_000, 'prj_b'), ({ createAgent }) => createAgent({ config: { provider: 'codex/x' } }))

    expect([(refused as ReviewerExit).code, (refused as ReviewerExit).message]).toEqual([
      5,
      `Paseo project choice needed: several Paseo projects have the main checkout ${realpathSync(repo)} as their root (prj_a, prj_b); pass --project <id>`,
    ])
    expect(chosen.id).toBe('agent-1')
    expect(fake.workspaceCreates).toEqual([{ source: { kind: 'directory', path: worktreeDir, projectId: 'prj_b' }, background: true }])
  })

  test('a chosen project that does not exist is refused as a setup error', async () => {
    const fake = fakeRepo()

    const error = await placeOne(fake, 'prj_missing')

    expect([(error as ReviewerExit).code, (error as ReviewerExit).message]).toEqual([5, 'Paseo project choice needed: project prj_missing given by --project does not exist'])
    expect(fake.workspaceCreates).toEqual([])
  })

  describe('several projects on the main checkout', () => {
    const projects = () => [
      { projectId: 'prj_a', projectRootPath: repo },
      { projectId: 'prj_b', projectRootPath: repo },
    ]

    test('the current workspace on the tree in one of them settles the choice and hosts the reviewer', async () => {
      const fake = fakeRepo({
        projects: projects(),
        workspaces: [workspaceAt(worktreeDir, 'wks_in_a', 'prj_a'), workspaceAt(worktreeDir, 'wks_orchestrator', 'prj_b')],
      })

      await startReviewers(fake, orchestrator)

      expect([fake.placedIn, fake.workspaceCreates]).toEqual([['wks_orchestrator'], []])
    })

    test('the current workspace counts by the real path of the tree, not its spelling', async () => {
      const link = join(dir, 'link')
      symlinkSync(worktreeDir, link)
      const fake = fakeRepo({ projects: projects(), workspaces: [workspaceAt(worktreeDir, 'wks_in_a', 'prj_a'), workspaceAt(link, 'wks_orchestrator', 'prj_b')] })

      await startReviewers(fake, orchestrator)

      expect(fake.placedIn).toEqual(['wks_orchestrator'])
    })

    test('a current workspace that is being archived does not settle the choice', async () => {
      const fake = fakeRepo({
        projects: projects(),
        workspaces: [{ ...workspaceAt(worktreeDir, 'wks_orchestrator', 'prj_b'), archivingAt: '2026-12-13T10:00:00.000Z' }],
      })

      const error = await placeOrchestrated(fake)

      expect([(error as ReviewerExit).code, (error as ReviewerExit).message]).toEqual([
        5,
        `Paseo project choice needed: several Paseo projects have the main checkout ${realpathSync(repo)} as their root (prj_a, prj_b); pass --project <id>`,
      ])
      expect([fake.placedIn, fake.workspaceCreates]).toEqual([[], []])
    })

    test('a current workspace on another directory of the repository does not settle the choice', async () => {
      const fake = fakeRepo({ projects: projects(), workspaces: [workspaceAt(repo, 'wks_orchestrator', 'prj_b')] })

      const error = await placeOrchestrated(fake)

      expect((error as ReviewerExit).code).toBe(5)
      expect(fake.workspaceCreates).toEqual([])
    })

    test('a current workspace on the tree in a project rooted elsewhere is not taken as the choice', async () => {
      const fake = fakeRepo({
        projects: [...projects(), { projectId: 'prj_worktree', projectRootPath: worktreeDir }],
        workspaces: [workspaceAt(worktreeDir, 'wks_orchestrator', 'prj_worktree')],
      })

      const error = await placeOrchestrated(fake)

      expect((error as ReviewerExit).code).toBe(5)
      expect(fake.workspaceCreates).toEqual([])
    })

    test('an explicit --project wins over the current workspace', async () => {
      const fake = fakeRepo({
        projects: projects(),
        workspaces: [workspaceAt(worktreeDir, 'wks_orchestrator', 'prj_b'), workspaceAt(worktreeDir, 'wks_in_a', 'prj_a')],
      })

      await withPaseoWorkspace(bracket(fake, orchestrator, 60_000, 'prj_a'), ({ createAgent }) => createAgent({ config: { provider: 'codex/x' } }))

      expect([fake.placedIn, fake.workspaceCreates]).toEqual([['wks_in_a'], []])
    })
  })

  describe('several projects on the main checkout, stored by different paths', () => {
    let real: { projectId: string; projectRootPath: string }
    let linked: typeof real
    let linkedAgain: typeof real

    beforeEach(() => {
      const root = realpathSync(repo)
      symlinkSync(root, join(dir, 'old-location'))
      symlinkSync(root, join(dir, 'older-location'))
      real = { projectId: 'prj_real', projectRootPath: root }
      linked = { projectId: 'prj_linked', projectRootPath: join(dir, 'old-location') }
      linkedAgain = { projectId: 'prj_linked_again', projectRootPath: join(dir, 'older-location') }
    })

    test.each([
      ['listed first', () => [real, linked]],
      ['listed last', () => [linked, real]],
      ['stored with a trailing slash', () => [linked, { ...real, projectRootPath: `${real.projectRootPath}/` }]],
    ])('the only one stored by the real path is used without a question and named on stderr: %s', async (_, projects) => {
      const fake = fakeRepo({ projects: projects() })

      await placeOne(fake)

      expect(fake.workspaceCreates).toEqual([{ source: { kind: 'directory', path: worktreeDir, projectId: 'prj_real' }, background: true }])
      expect(stderr).toContain('project: prj_real chosen by its real path, skipped prj_linked\n')
    })

    test.each([
      ['none is stored by the real path', () => [linked, linkedAgain], 'prj_linked, prj_linked_again'],
      ['two are stored by the real path', () => [linked, real, { ...real, projectId: 'prj_real_too' }], 'prj_linked, prj_real, prj_real_too'],
    ])('the placement is still refused when %s', async (_, projects, ids) => {
      const fake = fakeRepo({ projects: projects() })

      const error = await placeOne(fake)

      expect([(error as ReviewerExit).code, (error as ReviewerExit).message]).toEqual([
        5,
        `Paseo project choice needed: several Paseo projects have the main checkout ${realpathSync(repo)} as their root (${ids}); pass --project <id>`,
      ])
      expect(fake.workspaceCreates).toEqual([])
    })

    test('the current workspace on the tree in the symlinked project wins over the real path', async () => {
      const fake = fakeRepo({ projects: [real, linked], workspaces: [workspaceAt(worktreeDir, 'wks_orchestrator', 'prj_linked')] })

      await placeOrchestrated(fake)

      expect([fake.placedIn, fake.workspaceCreates]).toEqual([['wks_orchestrator'], []])
    })

    test('an explicit --project naming the symlinked project wins over the real path', async () => {
      const fake = fakeRepo({ projects: [real, linked] })

      await placeOne(fake, 'prj_linked')

      expect(fake.workspaceCreates.map(({ source }) => source.projectId)).toEqual(['prj_linked'])
    })
  })

  test.each([
    ['is being archived', { archivingAt: '2026-12-13T10:00:00.000Z' }],
    ['sits in another project', { projectId: 'prj_other' }],
    ['sits on another directory', { workspaceDirectory: '/elsewhere' }],
  ])('a created workspace that %s is refused: no agent starts in it and it is not archived', async (_, createdOverride) => {
    const fake = fakeRepo({ createdOverride })

    const error = await placeOne(fake)

    expect((error as ReviewerExit).code).toBe(1)
    expect((error as ReviewerExit).message).toStartWith(`cannot prepare a Paseo workspace for ${worktreeDir}: Paseo daemon answered the creation of a workspace on ${worktreeDir} in project prj_main with workspace wks_created_1`)
    expect((error as ReviewerExit).message).toEndWith('; no agent started and nothing archived')
    expect([fake.placedIn, fake.archivedWorkspaces, fake.workspaceCreates.length]).toEqual([[], [], 1])
  })

  function placeOrchestrated(fake: FakeWorkspaces) {
    return withPaseoWorkspace(bracket(fake, orchestrator), ({ createAgent }) => createAgent({ config: { provider: 'codex/x' } }).catch((caught: unknown) => caught))
  }

  function placeOne(fake: FakeWorkspaces, projectId: string | null = null) {
    return withPaseoWorkspace(bracket(fake, standalone, 60_000, projectId), ({ createAgent }) =>
      createAgent({ config: { provider: 'codex/x' } }).catch((caught: unknown) => caught),
    )
  }

  test('two reviews of the same worktree one after another create one workspace and the second reuses it', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })

    await startReviewers(fake, orchestrator)
    await startReviewers(fake, orchestrator)

    expect(fake.workspaceCreates.length).toBe(1)
    expect(fake.placedIn).toEqual(['wks_created_1', 'wks_created_1'])
  })

  test('reviews of a new worktree started at the same time create exactly one workspace', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })

    await Promise.all([startReviewers(fake, orchestrator), startReviewers(fake, orchestrator), startReviewers(fake, orchestrator)])

    expect(fake.workspaceCreates.length).toBe(1)
    expect(fake.placedIn).toEqual(['wks_created_1', 'wks_created_1', 'wks_created_1'])
  })

  test('every agent of one review, fallbacks included, goes into the one workspace placed for it', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(repo, 'wks_orchestrator')], agentErrors: [new Error('spawn codex ENOENT')] })

    expect(await startReviewers(fake, orchestrator, 2)).toEqual(['spawn codex ENOENT', 'agent-2'])
    expect([fake.workspaceCreates.length, fake.placedIn, fake.archivedWorkspaces]).toEqual([1, ['wks_created_1', 'wks_created_1'], []])
  })

  test('every reviewer attempt, fallbacks included, is a background agent under the confirmed caller', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(worktreeDir, 'wks_orchestrator')], agentErrors: [new Error('spawn codex ENOENT')] })

    await startReviewers(fake, orchestrator, 2)

    expect(fake.agentCreates).toEqual([
      { config: { provider: 'codex/x' }, background: true, parent: 'agent-orchestrator' },
      { config: { provider: 'codex/x' }, background: true, parent: 'agent-orchestrator' },
    ])
  })

  test('a reviewer without a confirmed caller is still a background agent and names no parent', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(worktreeDir)] })

    await startReviewers(fake, standalone)

    expect(fake.agentCreates).toEqual([{ config: { provider: 'codex/x' }, background: true }])
  })

  test('when no reviewer starts, the workspace this review created is archived', async () => {
    const fake = fakeRepo({
      workspaces: [workspaceAt(repo, 'wks_orchestrator')],
      agentErrors: [new Error('spawn codex ENOENT'), new Error('Not logged in')],
    })
    fake.startAgent({ id: 'agent-orchestrator', workspaceId: 'wks_orchestrator', background: false, archivedAt: null })

    await startReviewers(fake, orchestrator, 2)

    expect([fake.placedIn, fake.archivedWorkspaces]).toEqual([['wks_created_1', 'wks_created_1'], ['wks_created_1']])
  })

  test('a review started while the creator of a new workspace is still failing to start reviewers never lands in that workspace before it is discarded', async () => {
    const fake = fakeRepo({
      workspaces: [workspaceAt(repo, 'wks_orchestrator')],
      failingProviders: ['codex/broken', 'claude/broken'],
      agentListDelayMs: 300,
    })
    let second: Promise<string[]> | null = null

    const first = await withPaseoWorkspace(bracket(fake, orchestrator), async ({ createAgent }) => {
      const outcomes = [await createAgent({ config: { provider: 'codex/broken' } }).catch((error: Error) => error.message)]
      second = startReviewers(fake, orchestrator)
      await Bun.sleep(300)
      outcomes.push(await createAgent({ config: { provider: 'claude/broken' } }).catch((error: Error) => error.message))

      return outcomes
    })

    expect(first).toEqual(['codex/broken не запустился', 'claude/broken не запустился'])
    expect(await (second as unknown as Promise<string[]>)).toEqual(['agent-3'])
    expect([fake.placedIn, fake.archivedWorkspaces]).toEqual([['wks_created_1', 'wks_created_1', 'wks_created_2'], ['wks_created_1']])
  })

  test('a created workspace where another client has run an agent is kept when no reviewer of this review starts', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(repo, 'wks_orchestrator')], failingProviders: ['codex/broken', 'claude/broken'] })
    for (let index = 0; index < 250; index++) fake.startAgent({ id: `agent-filler-${index}`, workspaceId: 'wks_orchestrator', background: false, archivedAt: null })

    await withPaseoWorkspace(bracket(fake, orchestrator), async ({ createAgent }) => {
      await createAgent({ config: { provider: 'codex/broken' } }).catch(() => null)
      fake.startAgent({ id: 'agent-other', workspaceId: 'wks_created_1', background: true, archivedAt: '2026-12-13T10:00:00.000Z' })
      await createAgent({ config: { provider: 'claude/broken' } }).catch(() => null)
    })

    expect(fake.archivedWorkspaces).toEqual([])
    expect(stderr).toContain('workspace wks_created_1 kept: it already has agents (agent-other)\n')
  })

  test('a created workspace whose agents cannot be listed is kept rather than archived blind', async () => {
    const fake = fakeRepo({
      workspaces: [workspaceAt(repo, 'wks_orchestrator')],
      failingProviders: ['codex/x'],
      agentListError: new Error('daemon went away'),
    })

    await startReviewers(fake, orchestrator)

    expect(fake.archivedWorkspaces).toEqual([])
    expect(stderr).toContain('workspace wks_created_1 kept: cannot check its agents: Error: daemon went away\n')
  })

  test('once its reviewer has started, a review that created the workspace lets the next review place without waiting for it to finish', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })

    const outcomes = await withPaseoWorkspace(bracket(fake, orchestrator), async ({ createAgent }) => {
      const { id } = await createAgent({ config: { provider: 'codex/x' } })
      const next = await withPaseoWorkspace(bracket(fake, orchestrator, 300), ({ createAgent: createNext }) =>
        createNext({ config: { provider: 'codex/x' } }).then((agent) => agent.id, (error: Error) => error.message),
      )

      return [id, next]
    })

    expect(outcomes).toEqual(['agent-1', 'agent-2'])
    expect([fake.workspaceCreates.length, fake.placedIn]).toEqual([1, ['wks_created_1', 'wks_created_1']])
  })

  test('a placement that fails after taking the lock frees it for the next review', async () => {
    let failCreate = true
    const fake = fakeRepo({
      workspaces: [workspaceAt(repo, 'wks_orchestrator')],
      onWorkspaceCreate: () => {
        if (failCreate) {
          failCreate = false
          throw new Error('daemon refused')
        }
      },
    })
    const startWithShortLock = () =>
      withPaseoWorkspace(bracket(fake, orchestrator, 300), ({ createAgent }) =>
        createAgent({ config: { provider: 'codex/x' } }).then(({ id }) => id, (error: Error) => error.message),
      )

    expect(await startWithShortLock()).toBe(`cannot prepare a Paseo workspace for ${worktreeDir}: daemon refused`)
    expect(await startWithShortLock()).toBe('agent-1')
  })

  test('a lock file that cannot be opened fails the placement as a review failure', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })
    const missingDir = join(dir, 'missing')

    const outcome = await withPaseoWorkspace({ ...bracket(fake, orchestrator), lockDir: missingDir }, ({ createAgent }) =>
      createAgent({ config: { provider: 'codex/x' } }).catch((caught: unknown) => caught),
    )

    expect(outcome).toBeInstanceOf(ReviewerExit)
    expect((outcome as ReviewerExit).code).toBe(1)
    expect((outcome as ReviewerExit).message).toStartWith(`cannot prepare a Paseo workspace for ${worktreeDir}: ENOENT`)
    expect([fake.placedIn, fake.workspaceCreates]).toEqual([[], []])
  })

  test('a reused workspace is never archived, even when no reviewer starts in it', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(worktreeDir)], agentErrors: [new Error('spawn codex ENOENT')] })

    await startReviewers(fake, orchestrator)

    expect([fake.placedIn, fake.archivedWorkspaces]).toEqual([['wks_existing'], []])
  })

  test('a created workspace on a Paseo worktree is left in place when no reviewer starts, since archiving would delete the worktree', async () => {
    const fake = fakeRepo({
      workspaces: [workspaceAt(repo, 'wks_orchestrator')],
      createdWorktreeSlug: 'wt',
      agentErrors: [new Error('spawn codex ENOENT')],
    })

    await startReviewers(fake, orchestrator)

    expect(fake.archivedWorkspaces).toEqual([])
    expect(stderr).toContain('workspace wks_created_1 kept: it is on a Paseo worktree, archiving would delete the worktree\n')
  })

  test('a review that ends normally leaves no signal handler behind', async () => {
    const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]

    await startReviewers(fakeRepo({ workspaces: [workspaceAt(worktreeDir)] }), orchestrator)

    expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual(before)
  })

  test('a review that never creates an agent places no workspace', async () => {
    const fake = fakeRepo()

    await startReviewers(fake, orchestrator, 0)

    expect(fake.workspaceCreates).toEqual([])
  })

  test('an interrupt while the workspace is being created starts no agent, archives the empty workspace and fails the review', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(repo, 'wks_orchestrator')], onWorkspaceCreate: () => void process.emit('SIGINT') })

    const error = await withPaseoWorkspace(bracket(fake, orchestrator), ({ createAgent }) => createAgent({ config: { provider: 'codex/x' } })).catch(
      (caught: unknown) => caught,
    )

    expect(error).toBeInstanceOf(ReviewerExit)
    expect([(error as ReviewerExit).code, (error as ReviewerExit).message]).toEqual([1, 'review interrupted by SIGINT'])
    expect([fake.placedIn, fake.archivedWorkspaces]).toEqual([[], ['wks_created_1']])
    expect(process.listenerCount('SIGINT')).toBe(0)
  })

  test('an interrupt aborts the signal handed to the review with an exit that fails it', async () => {
    const reason = await withPaseoWorkspace(bracket(fakeRepo(), orchestrator), async ({ signal }) => {
      process.emit('SIGTERM')

      return signal.reason
    })

    expect(reason).toBeInstanceOf(ReviewerExit)
    expect([(reason as ReviewerExit).code, (reason as ReviewerExit).message]).toEqual([1, 'review interrupted by SIGTERM'])
    expect(process.listenerCount('SIGTERM')).toBe(0)
  })

  test('a review waiting on a lock held by another review runs out of time exactly at its own deadline, not before, and names the lock', async () => {
    const lockPath = await discoverLockPath()
    const held = tryLockFile(lockPath)
    const fake = fakeRepo({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })
    const input = bracket(fake, orchestrator, 600_000)
    const settled: unknown[] = []

    const waiting = withPaseoWorkspace(input, ({ createAgent }) =>
      createAgent({ config: { provider: 'codex/x' } }).catch((caught: unknown) => caught),
    ).then((outcome) => void settled.push(outcome))
    setSystemTime(new Date(input.deadline - 1))
    await Bun.sleep(500)
    const settledBeforeDeadline = settled.length
    setSystemTime(new Date(input.deadline))
    await waiting
    held?.release()

    expect(settledBeforeDeadline).toBe(0)
    expect(settled[0]).toBeInstanceOf(PlacementTimeUp)
    expect([(settled[0] as ReviewerExit).code, (settled[0] as ReviewerExit).message]).toEqual([1, 'review time ran out before a reviewer started'])
    expect(stderr).toContain(`workspace lock ${lockPath} not acquired before the review deadline\n`)
    expect(fake.workspaceCreates).toEqual([])
  })

  test('a review with time left keeps waiting for a lock held longer than two minutes and then places its reviewer', async () => {
    const lockPath = await discoverLockPath()
    const held = tryLockFile(lockPath)
    const fake = fakeRepo({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })
    const start = Date.now()

    const waiting = withPaseoWorkspace(bracket(fake, orchestrator, 20 * 60_000), ({ createAgent }) =>
      createAgent({ config: { provider: 'codex/x' } }).then(({ id }) => id, (error: Error) => error.message),
    )
    await Bun.sleep(300)
    setSystemTime(new Date(start + 121_000))
    await Bun.sleep(500)
    held?.release()

    expect(await waiting).toBe('agent-1')
    expect([fake.workspaceCreates.length, fake.placedIn]).toEqual([1, ['wks_created_1']])
  })

  test('a review that gets the lock only after its deadline starts no agent, discards the workspace it created and frees the lock', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })
    setSystemTime(new Date())

    const outcome = await withPaseoWorkspace(bracket(fake, orchestrator, 0), ({ createAgent }) =>
      createAgent({ config: { provider: 'codex/x' } }).catch((caught: unknown) => caught),
    )

    expect(outcome).toBeInstanceOf(PlacementTimeUp)
    expect([(outcome as ReviewerExit).code, (outcome as ReviewerExit).message]).toEqual([1, 'review time ran out before a reviewer started'])
    expect([fake.workspaceCreates.length, fake.placedIn, fake.archivedWorkspaces]).toEqual([1, [], ['wks_created_1']])
    expect(await startReviewers(fake, orchestrator)).toEqual(['agent-1'])
  })

  test('a lock left by a crashed process does not block the next review', async () => {
    const lockPath = await discoverLockPath()
    const fake = fakeRepo({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })
    const holder = Bun.spawn(
      ['bun', '-e', `const { tryLockFile } = await import(${JSON.stringify(reviewSlot)}); tryLockFile(${JSON.stringify(lockPath)}); console.log('held'); await Bun.sleep(60000)`],
      { stdout: 'pipe', stderr: 'ignore' },
    )
    await new Response(holder.stdout).body?.getReader().read()
    expect(tryLockFile(lockPath)).toBeNull()

    holder.kill('SIGKILL')
    await holder.exited

    expect(await startReviewers(fake, orchestrator)).toEqual(['agent-1'])
  }, 15_000)

  async function discoverLockPath(): Promise<string> {
    await startReviewers(fakeRepo({ workspaces: [workspaceAt(worktreeDir)] }), orchestrator)
    const files = readdirSync(lockDir)
    expect(files).toEqual([expect.stringMatching(/^workspace-[0-9a-f]{16}\.lock$/)])

    return join(lockDir, files[0] as string)
  }
})

function git(args: string[]) {
  const result = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
}

function commit(repo: string) {
  git(['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
}
