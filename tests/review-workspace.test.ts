import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { tryLockFile } from '../.apm/skills/review-cycle/scripts/review-slot'
import { ReviewTimeUp, type WorkspaceSession, withReviewWorkspace } from '../.apm/skills/review-cycle/scripts/review-workspace'
import { ReviewerExit } from '../.apm/skills/review-cycle/scripts/reviewer-exit'

const reviewSlot = resolve(import.meta.dir, '..', '.apm', 'skills', 'review-cycle', 'scripts', 'review-slot.ts')

interface FakeWorkspace {
  id: string
  projectId: string
  workspaceDirectory: string
  archivingAt?: string | null
  worktreeSlug?: string
}

interface FakePlacement {
  workspaces?: FakeWorkspace[]
  projects?: Array<{ projectId: string; projectRootPath: string }>
  createdWorktreeSlug?: string
  agentErrors?: Array<Error | null>
  failingProviders?: string[]
  agentListError?: Error
  agentListDelayMs?: number
  onWorkspaceCreate?: () => void | Promise<void>
}

interface FakeAgent {
  id: string
  workspaceId: string
  background: boolean
  archivedAt: string | null
}

interface AgentListCall {
  includeBackground?: boolean
  filter?: { includeArchived?: boolean; includeBackground?: boolean }
  page: { limit: number; cursor?: string }
}

interface WorkspaceCreateCall {
  source: { kind: string; path: string; projectId?: string }
  background?: boolean
  callerAgentId?: string
}

function workspaceAt(dir: string, id = 'wks_existing', projectId = 'prj_main'): FakeWorkspace {
  return { id, projectId, workspaceDirectory: dir, archivingAt: null }
}

function fakeWorkspaces(placement: FakePlacement = {}) {
  const workspaces = [...(placement.workspaces ?? [])]
  const placedIn: string[] = []
  const workspaceCreates: WorkspaceCreateCall[] = []
  const addedProjects: string[] = []
  const archivedWorkspaces: string[] = []
  const agentErrors = [...(placement.agentErrors ?? [])]
  const agents: FakeAgent[] = []
  const startAgent = (agent: FakeAgent) => void agents.push(agent)
  const session = {
    api: {
      agents: {
        list: async ({ includeBackground, filter, page }: AgentListCall) => {
          if (placement.agentListError !== undefined) throw placement.agentListError
          await Bun.sleep(placement.agentListDelayMs ?? 0)
          const visible = agents.filter(
            (agent) => (filter?.includeArchived || agent.archivedAt === null) && (includeBackground || filter?.includeBackground || !agent.background),
          )
          const offset = Number(page.cursor ?? 0)
          const next = offset + page.limit

          return {
            entries: visible.slice(offset, next).map((agent) => ({ agent })),
            pageInfo: { hasMore: next < visible.length, nextCursor: next < visible.length ? String(next) : null },
          }
        },
      },
      workspaces: {
        list: async ({ page }: { page: { limit: number; cursor?: string } }) => {
          const offset = Number(page.cursor ?? 0)
          const next = offset + page.limit

          return {
            entries: workspaces.slice(offset, next),
            pageInfo: { hasMore: next < workspaces.length, nextCursor: next < workspaces.length ? String(next) : null },
          }
        },
        ref: (workspace: FakeWorkspace) => ({
          agents: {
            create: async ({ config }: { config: { provider: string } }) => {
              placedIn.push(workspace.id)
              const error = agentErrors.shift() ?? null
              if (error !== null) throw error
              if (placement.failingProviders?.includes(config.provider)) throw new Error(`${config.provider} не запустился`)
              const id = `agent-${placedIn.length}`
              startAgent({ id, workspaceId: workspace.id, background: true, archivedAt: null })

              return { id }
            },
          },
        }),
        create: async (options: WorkspaceCreateCall) => {
          workspaceCreates.push(options)
          await placement.onWorkspaceCreate?.()
          await Bun.sleep(20)
          const workspace: FakeWorkspace = {
            id: `wks_created_${workspaceCreates.length}`,
            projectId: options.source.projectId ?? 'prj_of_worktree',
            workspaceDirectory: options.source.path,
            archivingAt: null,
            ...(placement.createdWorktreeSlug === undefined ? {} : { worktreeSlug: placement.createdWorktreeSlug }),
          }
          workspaces.push(workspace)

          return { current: () => workspace }
        },
        archive: async (workspaceId: string) => {
          archivedWorkspaces.push(workspaceId)
          workspaces.splice(
            workspaces.findIndex((workspace) => workspace.id === workspaceId),
            1,
          )
          return { error: null }
        },
      },
      projects: {
        list: async () => ({ projects: placement.projects ?? [] }),
      },
    },
    daemon: {
      addProject: async (cwd: string) => {
        addedProjects.push(cwd)
        return { project: { projectId: 'prj_added', projectRootPath: cwd }, error: null }
      },
    },
  } as unknown as WorkspaceSession

  return { session, placedIn, workspaceCreates, addedProjects, archivedWorkspaces, startAgent }
}

type FakeWorkspaces = ReturnType<typeof fakeWorkspaces>

describe('withReviewWorkspace', () => {
  const orchestrator = { ownWorkspaceId: 'wks_orchestrator', callerAgentId: 'agent-orchestrator' }
  const standalone = { ownWorkspaceId: null, callerAgentId: null }
  let dir: string
  let lockDir: string
  let repo: string
  let worktreeDir: string
  let otherRepo: string
  let stderr: string[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'review-workspace-'))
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

  function bracket(fake: FakeWorkspaces, caller: { ownWorkspaceId: string | null; callerAgentId: string | null }, remainingMs = 60_000) {
    return { session: fake.session, worktree: worktreeDir, lockDir, deadline: Date.now() + remainingMs, ...caller }
  }

  function startReviewers(fake: FakeWorkspaces, caller: typeof orchestrator | typeof standalone, count = 1, provider = 'codex/x') {
    return withReviewWorkspace(bracket(fake, caller), async ({ createAgent }) => {
      const outcomes: string[] = []
      for (let index = 0; index < count; index++) {
        outcomes.push(await createAgent({ config: { provider } }).then(({ id }) => id, (error: Error) => error.message))
      }

      return outcomes
    })
  }

  test('the orchestrator workspace on the reviewed worktree hosts the reviewer even when another workspace there is listed first', async () => {
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(worktreeDir, 'wks_other'), workspaceAt(worktreeDir, 'wks_orchestrator')] })

    await startReviewers(fake, orchestrator)

    expect([fake.placedIn, fake.workspaceCreates]).toEqual([['wks_orchestrator'], []])
  })

  test('a workspace already on the worktree is reused even when it sits past the first page of the listing', async () => {
    const fillers = Array.from({ length: 250 }, (_, index) => workspaceAt(join(dir, `elsewhere-${index}`), `wks_filler_${index}`))
    fillers.splice(230, 0, workspaceAt(worktreeDir, 'wks_far'))
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(repo, 'wks_orchestrator'), ...fillers] })

    await startReviewers(fake, orchestrator)

    expect([fake.placedIn, fake.workspaceCreates, fake.addedProjects, fake.archivedWorkspaces]).toEqual([['wks_far'], [], [], []])
  })

  test('without a workspace on the worktree a background one is created in the orchestrator project of the same repo and kept after hosting a reviewer', async () => {
    const fake = fakeWorkspaces({
      workspaces: [
        { ...workspaceAt(worktreeDir, 'wks_archiving'), archivingAt: '2026-12-13T10:00:00.000Z' },
        workspaceAt(repo, 'wks_orchestrator', 'prj_orchestrator'),
      ],
      projects: [{ projectId: 'prj_main', projectRootPath: repo }],
    })

    await startReviewers(fake, orchestrator)

    expect(fake.workspaceCreates).toEqual([
      {
        source: { kind: 'directory', path: worktreeDir, projectId: 'prj_orchestrator' },
        background: true,
        callerAgentId: 'agent-orchestrator',
      },
    ])
    expect([fake.placedIn, fake.addedProjects, fake.archivedWorkspaces]).toEqual([['wks_created_1'], [], []])
  })

  test('an orchestrator in another repo does not lend its project; the project of the main checkout is used', async () => {
    const fake = fakeWorkspaces({
      workspaces: [workspaceAt(otherRepo, 'wks_orchestrator', 'prj_other')],
      projects: [
        { projectId: 'prj_other', projectRootPath: otherRepo },
        { projectId: 'prj_main', projectRootPath: repo },
      ],
    })

    await startReviewers(fake, orchestrator)

    expect(fake.workspaceCreates.map(({ source }) => source.projectId)).toEqual(['prj_main'])
  })

  test('with no project for the main checkout one is added for its root, never for the worktree itself', async () => {
    const fake = fakeWorkspaces({ projects: [{ projectId: 'prj_worktree', projectRootPath: worktreeDir }] })

    await startReviewers(fake, standalone)

    expect(fake.addedProjects).toEqual([realpathSync(repo)])
    expect(fake.workspaceCreates).toEqual([{ source: { kind: 'directory', path: worktreeDir, projectId: 'prj_added' }, background: true }])
  })

  test('two reviews of the same worktree one after another create one workspace and the second reuses it', async () => {
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })

    await startReviewers(fake, orchestrator)
    await startReviewers(fake, orchestrator)

    expect(fake.workspaceCreates.length).toBe(1)
    expect(fake.placedIn).toEqual(['wks_created_1', 'wks_created_1'])
  })

  test('reviews of a new worktree started at the same time create exactly one workspace', async () => {
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })

    await Promise.all([startReviewers(fake, orchestrator), startReviewers(fake, orchestrator), startReviewers(fake, orchestrator)])

    expect(fake.workspaceCreates.length).toBe(1)
    expect(fake.placedIn).toEqual(['wks_created_1', 'wks_created_1', 'wks_created_1'])
  })

  test('every agent of one review, fallbacks included, goes into the one workspace placed for it', async () => {
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(repo, 'wks_orchestrator')], agentErrors: [new Error('spawn codex ENOENT')] })

    expect(await startReviewers(fake, orchestrator, 2)).toEqual(['spawn codex ENOENT', 'agent-2'])
    expect([fake.workspaceCreates.length, fake.placedIn, fake.archivedWorkspaces]).toEqual([1, ['wks_created_1', 'wks_created_1'], []])
  })

  test('when no reviewer starts, the workspace this review created is archived', async () => {
    const fake = fakeWorkspaces({
      workspaces: [workspaceAt(repo, 'wks_orchestrator')],
      agentErrors: [new Error('spawn codex ENOENT'), new Error('Not logged in')],
    })
    fake.startAgent({ id: 'agent-orchestrator', workspaceId: 'wks_orchestrator', background: false, archivedAt: null })

    await startReviewers(fake, orchestrator, 2)

    expect([fake.placedIn, fake.archivedWorkspaces]).toEqual([['wks_created_1', 'wks_created_1'], ['wks_created_1']])
  })

  test('a review started while the creator of a new workspace is still failing to start reviewers never lands in that workspace before it is discarded', async () => {
    const fake = fakeWorkspaces({
      workspaces: [workspaceAt(repo, 'wks_orchestrator')],
      failingProviders: ['codex/broken', 'claude/broken'],
      agentListDelayMs: 300,
    })
    let second: Promise<string[]> | null = null

    const first = await withReviewWorkspace(bracket(fake, orchestrator), async ({ createAgent }) => {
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
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(repo, 'wks_orchestrator')], failingProviders: ['codex/broken', 'claude/broken'] })
    for (let index = 0; index < 250; index++) fake.startAgent({ id: `agent-filler-${index}`, workspaceId: 'wks_orchestrator', background: false, archivedAt: null })

    await withReviewWorkspace(bracket(fake, orchestrator), async ({ createAgent }) => {
      await createAgent({ config: { provider: 'codex/broken' } }).catch(() => null)
      fake.startAgent({ id: 'agent-other', workspaceId: 'wks_created_1', background: true, archivedAt: '2026-12-13T10:00:00.000Z' })
      await createAgent({ config: { provider: 'claude/broken' } }).catch(() => null)
    })

    expect(fake.archivedWorkspaces).toEqual([])
    expect(stderr).toContain('workspace wks_created_1 kept: it already has agents (agent-other)\n')
  })

  test('a created workspace whose agents cannot be listed is kept rather than archived blind', async () => {
    const fake = fakeWorkspaces({
      workspaces: [workspaceAt(repo, 'wks_orchestrator')],
      failingProviders: ['codex/x'],
      agentListError: new Error('daemon went away'),
    })

    await startReviewers(fake, orchestrator)

    expect(fake.archivedWorkspaces).toEqual([])
    expect(stderr).toContain('workspace wks_created_1 kept: cannot check its agents: Error: daemon went away\n')
  })

  test('once its reviewer has started, a review that created the workspace lets the next review place without waiting for it to finish', async () => {
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })

    const outcomes = await withReviewWorkspace(bracket(fake, orchestrator), async ({ createAgent }) => {
      const { id } = await createAgent({ config: { provider: 'codex/x' } })
      const next = await withReviewWorkspace(bracket(fake, orchestrator, 300), ({ createAgent: createNext }) =>
        createNext({ config: { provider: 'codex/x' } }).then((agent) => agent.id, (error: Error) => error.message),
      )

      return [id, next]
    })

    expect(outcomes).toEqual(['agent-1', 'agent-2'])
    expect([fake.workspaceCreates.length, fake.placedIn]).toEqual([1, ['wks_created_1', 'wks_created_1']])
  })

  test('a placement that fails after taking the lock frees it for the next review', async () => {
    let failCreate = true
    const fake = fakeWorkspaces({
      workspaces: [workspaceAt(repo, 'wks_orchestrator')],
      onWorkspaceCreate: () => {
        if (failCreate) {
          failCreate = false
          throw new Error('daemon refused')
        }
      },
    })
    const startWithShortLock = () =>
      withReviewWorkspace(bracket(fake, orchestrator, 300), ({ createAgent }) =>
        createAgent({ config: { provider: 'codex/x' } }).then(({ id }) => id, (error: Error) => error.message),
      )

    expect(await startWithShortLock()).toBe(`cannot prepare a Paseo workspace for ${worktreeDir}: daemon refused`)
    expect(await startWithShortLock()).toBe('agent-1')
  })

  test('a lock file that cannot be opened fails the placement as a review failure', async () => {
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })
    const missingDir = join(dir, 'missing')

    const outcome = await withReviewWorkspace({ ...bracket(fake, orchestrator), lockDir: missingDir }, ({ createAgent }) =>
      createAgent({ config: { provider: 'codex/x' } }).catch((caught: unknown) => caught),
    )

    expect(outcome).toBeInstanceOf(ReviewerExit)
    expect((outcome as ReviewerExit).code).toBe(1)
    expect((outcome as ReviewerExit).message).toStartWith(`cannot prepare a Paseo workspace for ${worktreeDir}: ENOENT`)
    expect([fake.placedIn, fake.workspaceCreates]).toEqual([[], []])
  })

  test('a reused workspace is never archived, even when no reviewer starts in it', async () => {
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(worktreeDir)], agentErrors: [new Error('spawn codex ENOENT')] })

    await startReviewers(fake, orchestrator)

    expect([fake.placedIn, fake.archivedWorkspaces]).toEqual([['wks_existing'], []])
  })

  test('a created workspace on a Paseo worktree is left in place when no reviewer starts, since archiving would delete the worktree', async () => {
    const fake = fakeWorkspaces({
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

    await startReviewers(fakeWorkspaces({ workspaces: [workspaceAt(worktreeDir)] }), orchestrator)

    expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual(before)
  })

  test('a review that never creates an agent places no workspace', async () => {
    const fake = fakeWorkspaces()

    await startReviewers(fake, orchestrator, 0)

    expect([fake.workspaceCreates, fake.addedProjects]).toEqual([[], []])
  })

  test('an interrupt while the workspace is being created starts no agent, archives the empty workspace and fails the review', async () => {
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(repo, 'wks_orchestrator')], onWorkspaceCreate: () => void process.emit('SIGINT') })

    const error = await withReviewWorkspace(bracket(fake, orchestrator), ({ createAgent }) => createAgent({ config: { provider: 'codex/x' } })).catch(
      (caught: unknown) => caught,
    )

    expect(error).toBeInstanceOf(ReviewerExit)
    expect([(error as ReviewerExit).code, (error as ReviewerExit).message]).toEqual([1, 'review interrupted by SIGINT'])
    expect([fake.placedIn, fake.archivedWorkspaces]).toEqual([[], ['wks_created_1']])
    expect(process.listenerCount('SIGINT')).toBe(0)
  })

  test('an interrupt aborts the signal handed to the review with an exit that fails it', async () => {
    const reason = await withReviewWorkspace(bracket(fakeWorkspaces(), orchestrator), async ({ signal }) => {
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
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })
    const input = bracket(fake, orchestrator, 600_000)
    const settled: unknown[] = []

    const waiting = withReviewWorkspace(input, ({ createAgent }) =>
      createAgent({ config: { provider: 'codex/x' } }).catch((caught: unknown) => caught),
    ).then((outcome) => void settled.push(outcome))
    setSystemTime(new Date(input.deadline - 1))
    await Bun.sleep(500)
    const settledBeforeDeadline = settled.length
    setSystemTime(new Date(input.deadline))
    await waiting
    held?.release()

    expect(settledBeforeDeadline).toBe(0)
    expect(settled[0]).toBeInstanceOf(ReviewTimeUp)
    expect([(settled[0] as ReviewerExit).code, (settled[0] as ReviewerExit).message]).toEqual([1, 'review time ran out before a reviewer started'])
    expect(stderr).toContain(`workspace lock ${lockPath} not acquired before the review deadline\n`)
    expect(fake.workspaceCreates).toEqual([])
  })

  test('a review with time left keeps waiting for a lock held longer than two minutes and then places its reviewer', async () => {
    const lockPath = await discoverLockPath()
    const held = tryLockFile(lockPath)
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })
    const start = Date.now()

    const waiting = withReviewWorkspace(bracket(fake, orchestrator, 20 * 60_000), ({ createAgent }) =>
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
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })
    setSystemTime(new Date())

    const outcome = await withReviewWorkspace(bracket(fake, orchestrator, 0), ({ createAgent }) =>
      createAgent({ config: { provider: 'codex/x' } }).catch((caught: unknown) => caught),
    )

    expect(outcome).toBeInstanceOf(ReviewTimeUp)
    expect([(outcome as ReviewerExit).code, (outcome as ReviewerExit).message]).toEqual([1, 'review time ran out before a reviewer started'])
    expect([fake.workspaceCreates.length, fake.placedIn, fake.archivedWorkspaces]).toEqual([1, [], ['wks_created_1']])
    expect(await startReviewers(fake, orchestrator)).toEqual(['agent-1'])
  })

  test('a lock left by a crashed process does not block the next review', async () => {
    const lockPath = await discoverLockPath()
    const fake = fakeWorkspaces({ workspaces: [workspaceAt(repo, 'wks_orchestrator')] })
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
    await startReviewers(fakeWorkspaces({ workspaces: [workspaceAt(worktreeDir)] }), orchestrator)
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
