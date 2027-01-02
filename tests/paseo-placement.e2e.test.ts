import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join, resolve } from 'node:path'

import { AgentRole } from '../.apm/skills/review-cycle/scripts/agent-role'
import { readCaller } from '../.apm/skills/review-cycle/scripts/paseo-session'
import { withPaseoWorkspace } from '../.apm/skills/review-cycle/scripts/paseo-workspace'
import { classifyRun } from '../.apm/skills/review-cycle/scripts/run-reviewer'
import { openReviewPool, tryLockFile } from '../.apm/skills/review-cycle/scripts/review-slot'
import {
  checkPreconditions,
  createLayout,
  type IsolatedLayout,
  type IsolatedPaseo,
  PASEO_CLI,
  type PaseoVersion,
  removeLayout,
  startIsolatedPaseo,
} from './fixtures/isolated-paseo'

const E2E = process.env.PASEO_PLACEMENT_E2E === '1'
const START_EXECUTOR = resolve(import.meta.dir, '..', '.apm', 'skills', 'review-cycle', 'scripts', 'start-executor.ts')
const MOCK_PROVIDER = 'mock/ten-second-stream'
const SCRIPT_ENV_DENYLIST = /^(PASEO_|AGENT_HARNESS|HEAVY_DIR$|REVIEW_)/
const SDK_PIN_HINT =
  'update the @getpaseo/client pin in agent-harness to the daemon version (the versioned imports in the review-cycle scripts, PASEO_SDK_VERSION in paseo-session.ts, the dependency in package.json, then bun install for bun.lock) and cut a release'
const VERSION_WARNINGS: Record<PaseoVersion, string> = {
  '0.21.1': '',
  '0.21.5': '',
  '0.22.1': `warning: Paseo daemon 0.22.1 is newer than SDK 0.21.1 in paseo-session.ts, continuing; ${SDK_PIN_HINT}\n`,
}

interface WorkspaceRow {
  id: string
  projectId: string
  cwd: string | null
  background: boolean
}

interface Snapshot {
  projects: Array<{ id: string; root: string }>
  visible: string[]
  all: WorkspaceRow[]
}

interface ExecutorRun {
  code: number
  stdout: string
  stderr: string
  started: { agentId: string; workspaceId: string | null; cwd: string | null; provider: string; title: string | null } | null
}

describe.skipIf(!E2E)('placement on an isolated Paseo daemon', () => {
  let layout: IsolatedLayout
  let paseo: IsolatedPaseo
  let repo: string
  let projectId: string
  let daemonVersion: PaseoVersion
  let versionWarning: string
  const trees: Record<string, string> = {}
  const leftovers: { pids: number[] | null } = { pids: null }

  beforeAll(async () => {
    daemonVersion = checkPreconditions()
    versionWarning = VERSION_WARNINGS[daemonVersion]
    layout = createLayout()
    paseo = await startIsolatedPaseo(layout)
    repo = makeRepo('repo')
    for (const name of ['baseline', 'fresh', 'hidden', 'failing', 'racing', 'interrupted', 'visible', 'external']) trees[name] = addWorktree(repo, name)
    const added = await paseo.client.addProject(repo)
    if (added.project === null) throw new Error(`cannot add the synthetic project: ${added.error}`)
    projectId = added.project.projectId
  }, 120_000)

  afterAll(async () => {
    leftovers.pids = (await paseo?.stop()) ?? []
    if (layout) removeLayout(layout)
    expect(leftovers.pids).toEqual([])
  }, 60_000)

  test('the daemon is the isolated one: loopback listen, own server id, own home, relay off', async () => {
    const config = (await Bun.file(join(layout.paseoHome, 'config.json')).json()) as { daemon: { listen: string; relay: { enabled: boolean } } }

    expect(paseo.listen).toMatch(/^127\.0\.0\.1:\d+$/)
    expect(paseo.serverId).toBe((await Bun.file(join(layout.paseoHome, 'server-id')).text()).trim())
    expect(paseo.client.getLastServerInfoMessage()?.version).toBe(daemonVersion)
    expect(config.daemon).toEqual({ listen: paseo.listen, relay: { enabled: false } })
    expect((await snapshot()).projects).toEqual([{ id: projectId, root: repo }])
  })

  test('baseline: paseo run --new-workspace local --cwd adds a visible project rooted at the external tree', async () => {
    const before = await snapshot()
    const result = Bun.spawnSync(
      [PASEO_CLI, 'run', '--host', paseo.listen, '--new-workspace', 'local', '--cwd', trees.baseline as string, '--provider', MOCK_PROVIDER, '--mode', 'load-test', '--no-wait', '--json', 'baseline brief'],
      { env: paseo.env, stdout: 'pipe', stderr: 'pipe' },
    )
    const after = await snapshot()
    const added = after.all.filter(({ id }) => !before.all.some((row) => row.id === id))

    expect(result.exitCode).toBe(0)
    expect(after.projects.length).toBe(before.projects.length + 1)
    expect(after.projects.find(({ id }) => id !== projectId)?.root).toBe(trees.baseline)
    expect(added).toEqual([{ id: expect.any(String), projectId: expect.not.stringMatching(projectId), cwd: trees.baseline as string, background: false }])
    expect(after.visible.length).toBe(before.visible.length + 1)
    report('baseline', before, after)
  })

  test('same tree in two projects: the executor ignores the stray visible project and gets one hidden workspace in the repository project', async () => {
    const before = await snapshot()

    const first = await runExecutor({ worktree: trees.baseline as string })
    const second = await runExecutor({ worktree: trees.baseline as string })
    const after = await snapshot()
    const created = after.all.filter(({ id }) => !before.all.some((row) => row.id === id))

    expect([first.code, second.code]).toEqual([0, 0])
    expect(created).toEqual([{ id: first.started?.workspaceId as string, projectId, cwd: trees.baseline as string, background: true }])
    expect(second.started?.workspaceId).toBe(first.started?.workspaceId as string)
    expect([after.projects, after.visible]).toEqual([before.projects, before.visible])
    report('same tree in two projects', before, after)
  }, 60_000)

  test('a new tree gets one hidden workspace; the executor keeps model, thinking, mode and child marker and can be continued by its id', async () => {
    const before = await snapshot()

    const run = await runExecutor({ worktree: trees.fresh as string })
    const after = await snapshot()
    const agentId = run.started?.agentId as string
    const inspected = paseoCli(['inspect', agentId, '--json'])
    const continued = paseoCli(['send', agentId, '--behavior', 'queue', '--no-wait', 'second synthetic brief'])
    const agent = (await paseo.client.fetchAgent(agentId))?.agent

    expect(run.code).toBe(0)
    expect(run.started).toMatchObject({ provider: MOCK_PROVIDER, cwd: trees.fresh, title: 'e2e executor' })
    expect(after.all.filter(({ id }) => !before.all.some((row) => row.id === id))).toEqual([
      { id: run.started?.workspaceId as string, projectId, cwd: trees.fresh as string, background: true },
    ])
    expect([after.projects, after.visible]).toEqual([before.projects, before.visible])
    expect([inspected.exitCode, continued.exitCode]).toEqual([0, 0])
    expect(agent).toMatchObject({ provider: 'mock', model: 'ten-second-stream', thinkingOptionId: 'high', currentModeId: 'load-test', cwd: trees.fresh })
    expect(await agentEnvMarker(agentId)).toBe('executor')
    report('new tree', before, after)
  }, 60_000)

  test('sequential executor, reviewer and executor on the same tree share the workspace the first one created', async () => {
    const before = await snapshot()

    const executor = await runExecutor({ worktree: trees.fresh as string })
    const reviewer = await placeReviewer(trees.fresh as string)
    const again = await runExecutor({ worktree: trees.fresh as string })
    const after = await snapshot()

    expect(after).toEqual(before)
    expect(new Set([executor.started?.workspaceId, reviewer, again.started?.workspaceId]).size).toBe(1)
  }, 60_000)

  test('a hidden workspace already on the tree in the repository project is reused, also as the current workspace with a stale caller agent', async () => {
    const hidden = await paseo.api.workspaces.create({ source: { kind: 'directory', path: trees.hidden as string, projectId }, background: true })
    const before = await snapshot()

    const run = await runExecutor({ worktree: trees.hidden as string })
    const current = await runExecutor({ worktree: trees.hidden as string, env: { PASEO_WORKSPACE_ID: hidden.id, PASEO_AGENT_ID: 'agent-stale' } })
    const after = await snapshot()

    expect([run.started?.workspaceId, current.started?.workspaceId]).toEqual([hidden.id, hidden.id])
    expect(after).toEqual(before)
  }, 60_000)

  test('a Codex executor that cannot start leaves no workspace, agent or change to the tree, and a retry creates exactly one workspace', async () => {
    const before = await snapshot()
    const agentsBefore = await countAgents()

    const failed = await runExecutor({ worktree: trees.failing as string, provider: 'codex/gpt-6.2-sol' })
    const afterFailure = await snapshot()
    const agentsAfterFailure = await countAgents()
    const retried = await runExecutor({ worktree: trees.failing as string })
    const afterRetry = await snapshot()

    expect(failed.code).toBe(1)
    expect(afterFailure).toEqual(before)
    expect(agentsAfterFailure).toBe(agentsBefore)
    expect(existsSync(trees.failing as string)).toBe(true)
    expect(git(['-C', trees.failing as string, 'status', '--porcelain'])).toBe('')
    expect(retried.code).toBe(0)
    expect(afterRetry.all.filter(({ id }) => !before.all.some((row) => row.id === id))).toEqual([
      { id: retried.started?.workspaceId as string, projectId, cwd: trees.failing as string, background: true },
    ])
    report('start failure then retry', before, afterRetry)
  }, 60_000)

  test('executors and reviewers started at once on a new tree create exactly one workspace', async () => {
    const before = await snapshot()

    const [first, second, reviewerA, reviewerB] = await Promise.all([
      runExecutor({ worktree: trees.racing as string }),
      runExecutor({ worktree: trees.racing as string }),
      placeReviewer(trees.racing as string),
      placeReviewer(trees.racing as string),
    ])
    const after = await snapshot()
    const created = after.all.filter(({ id }) => !before.all.some((row) => row.id === id))

    expect([first.code, second.code]).toEqual([0, 0])
    expect(created).toEqual([{ id: expect.any(String), projectId, cwd: trees.racing as string, background: true }])
    expect(new Set([first.started?.workspaceId, second.started?.workspaceId, reviewerA, reviewerB])).toEqual(new Set([created[0]?.id]))
    expect([after.projects, after.visible]).toEqual([before.projects, before.visible])
    report('concurrent executors and reviewers', before, after)
  }, 90_000)

  test('an executor interrupted while it waits for the workspace lock exits 1 and leaves nothing behind', async () => {
    const lockDir = openReviewPool({ env: { HEAVY_DIR: layout.heavy }, uid: userInfo().uid })
    const held = tryLockFile(join(lockDir, `workspace-${createHash('sha256').update(repo).digest('hex').slice(0, 16)}.lock`))
    const before = await snapshot()

    const running = runExecutor({ worktree: trees.interrupted as string, onSpawn: (child) => setTimeout(() => child.kill('SIGTERM'), 3000) })
    const run = await running
    held?.release()
    const after = await snapshot()

    expect(held).not.toBeNull()
    expect([run.code, run.stderr]).toEqual([1, `${versionWarning}executor start interrupted by SIGTERM\n`])
    expect(after).toEqual(before)
  }, 60_000)

  describe('executors and reviewers are hidden subagents of the orchestrator', () => {
    const PARENT_LABEL = 'paseo.parent-agent-id'
    let visibleWorkspace: string
    let orchestrator: string

    beforeAll(async () => {
      const workspace = await paseo.api.workspaces.create({ source: { kind: 'directory', path: trees.visible as string, projectId } })
      visibleWorkspace = workspace.id
      const agent = await paseo.api.workspaces
        .ref(workspace.id)
        .agents.create({ config: { provider: MOCK_PROVIDER, modeId: 'load-test' }, title: 'e2e orchestrator', prompt: 'synthetic orchestrator brief' })
      orchestrator = agent.id
    }, 60_000)

    const caller = () => ({ PASEO_AGENT_ID: orchestrator, PASEO_WORKSPACE_ID: visibleWorkspace })

    test('an executor and a reviewer on the visible workspace of the orchestrator are background children there and leave it visible', async () => {
      const before = await snapshot()

      const executor = await runExecutor({ worktree: trees.visible as string, env: caller() })
      const reviewer = await reviewUnder({ worktree: trees.visible as string, callerAgentId: orchestrator, ownWorkspaceId: visibleWorkspace })
      const after = await snapshot()

      expect(executor.code).toBe(0)
      expect(after).toEqual(before)
      expect(after.visible).toContain(visibleWorkspace)
      for (const id of [executor.started?.agentId as string, reviewer.agentId]) {
        expect(await agentFacts(id)).toEqual({ background: true, parent: orchestrator, cwd: trees.visible as string, workspaceId: visibleWorkspace, projectId })
      }
      expect(reviewer.failedAttempt).toContain('codex')
      const listed = await listedAgents(false)
      expect([listed.includes(orchestrator), listed.includes(executor.started?.agentId as string), listed.includes(reviewer.agentId)]).toEqual([true, false, false])
      expect(await listedAgents(true)).toEqual(expect.arrayContaining([orchestrator, executor.started?.agentId, reviewer.agentId]))
    }, 90_000)

    test('on an external tree they get the hidden workspace of that tree and its cwd, not the cwd of the orchestrator in another tree', async () => {
      const before = await snapshot()

      const executor = await runExecutor({ worktree: trees.external as string, env: caller() })
      const reviewer = await reviewUnder({ worktree: trees.external as string, callerAgentId: orchestrator, ownWorkspaceId: visibleWorkspace })
      const after = await snapshot()
      const created = after.all.filter(({ id }) => !before.all.some((row) => row.id === id))

      expect(created).toEqual([{ id: executor.started?.workspaceId as string, projectId, cwd: trees.external as string, background: true }])
      expect(after.visible).toEqual(before.visible)
      for (const id of [executor.started?.agentId as string, reviewer.agentId]) {
        expect(await agentFacts(id)).toEqual({ background: true, parent: orchestrator, cwd: trees.external as string, workspaceId: created[0]?.id, projectId })
      }
      report('hidden subagents on an external tree', before, after)
    }, 90_000)

    test('without a caller or with a stale one the executor starts standalone and still hidden', async () => {
      const alone = await runExecutor({ worktree: trees.external as string })
      const stale = await runExecutor({ worktree: trees.external as string, env: { PASEO_AGENT_ID: 'agent-stale' } })

      for (const run of [alone, stale]) {
        expect(run.code).toBe(0)
        expect(await agentFacts(run.started?.agentId as string)).toEqual({ background: true, parent: null, cwd: trees.external as string, workspaceId: run.started?.workspaceId, projectId })
      }
    }, 60_000)

    test('an archived orchestrator counts as stale: the executor and the reviewer start standalone and hidden instead of failing', async () => {
      const archived = await paseo.api.workspaces
        .ref(visibleWorkspace)
        .agents.create({ config: { provider: MOCK_PROVIDER, modeId: 'load-test' }, title: 'e2e archived orchestrator', prompt: 'synthetic orchestrator brief' })
      await archived.waitForFinish(60_000)
      await paseo.client.archiveAgent(archived.id)
      const env = { PASEO_AGENT_ID: archived.id, PASEO_WORKSPACE_ID: visibleWorkspace }

      const fetched = (await paseo.client.fetchAgent(archived.id))?.agent
      const reviewerCaller = await readCaller({ daemon: paseo.client, env })
      const executor = await runExecutor({ worktree: trees.visible as string, env })
      const reviewer = await reviewUnder({ worktree: trees.visible as string, ...reviewerCaller, ownWorkspaceId: visibleWorkspace })

      expect([fetched?.id, Boolean(fetched?.archivedAt)]).toEqual([archived.id, true])
      expect(reviewerCaller).toEqual({ ownWorkspaceId: visibleWorkspace, callerAgentId: null })
      expect([executor.code, executor.stderr]).toEqual([0, versionWarning])
      for (const id of [executor.started?.agentId as string, reviewer.agentId]) {
        expect(await agentFacts(id)).toEqual({ background: true, parent: null, cwd: trees.visible as string, workspaceId: visibleWorkspace, projectId })
      }
    }, 90_000)

    test('a hidden executor is worked by its id: it finishes with a report, takes a queued follow-up, and a reviewer result is classified by id', async () => {
      const executor = await runExecutor({ worktree: trees.visible as string, env: caller() })
      const agentId = executor.started?.agentId as string

      const waited = paseoCli(['wait', agentId, '--json'])
      const reply = paseoCli(['logs', agentId, '--filter', 'assistant_message', '--tail', '1', '--json'])
      const continued = paseoCli(['send', agentId, '--behavior', 'queue', '--no-wait', 'synthetic follow-up'])
      const reviewer = await reviewUnder({ worktree: trees.visible as string, callerAgentId: orchestrator, ownWorkspaceId: visibleWorkspace })
      const outcome = classifyRun(await paseo.api.agents.ref(reviewer.agentId).waitForFinish(60_000))

      expect([waited.exitCode, reply.exitCode, continued.exitCode]).toEqual([0, 0, 0])
      expect(reply.stdout.toString().length).toBeGreaterThan(2)
      expect(outcome).toMatchObject({ kind: 'rejected', reason: expect.stringContaining('report has no "СТАТУС: …" line') })
      expect(await agentFacts(agentId)).toMatchObject({ background: true, parent: orchestrator })
    }, 120_000)

    async function reviewUnder({ worktree, callerAgentId, ownWorkspaceId }: { worktree: string; callerAgentId: string | null; ownWorkspaceId: string | null }) {
      const input = {
        session: { api: paseo.api },
        worktree,
        projectId: null,
        ownWorkspaceId,
        callerAgentId,
        lockDir: openReviewPool({ env: { HEAVY_DIR: layout.heavy }, uid: userInfo().uid }),
        deadline: Date.now() + 60_000,
        role: AgentRole.Reviewer,
      }

      return withPaseoWorkspace(input, async ({ createAgent }) => {
        const failedAttempt = await createAgent({ config: { provider: 'codex/gpt-6.2-sol', modeId: 'auto' }, env: { AGENT_HARNESS_CHILD: 'reviewer' }, prompt: 'synthetic review brief' }).then(
          () => 'started',
          (error: Error) => error.message,
        )
        const agent = await createAgent({
          config: { provider: MOCK_PROVIDER, modeId: 'load-test' },
          env: { AGENT_HARNESS_CHILD: 'reviewer' },
          title: 'e2e reviewer',
          prompt: 'synthetic review brief',
        })

        return { agentId: agent.id, failedAttempt }
      })
    }

    async function agentFacts(agentId: string) {
      const found = await paseo.client.fetchAgent(agentId)
      const agent = found?.agent as { background?: boolean; labels?: Record<string, string>; cwd: string; workspaceId?: string | null } | undefined
      const workspace = (await listWorkspaces(true)).find(({ id }) => id === agent?.workspaceId)

      return {
        background: agent?.background === true,
        parent: agent?.labels?.[PARENT_LABEL] ?? null,
        cwd: agent?.cwd,
        workspaceId: agent?.workspaceId,
        projectId: workspace?.projectId,
      }
    }

    async function listedAgents(includeBackground: boolean): Promise<string[]> {
      const page = await paseo.api.agents.list({ includeBackground, filter: { includeBackground }, page: { limit: 200 } })

      return page.entries.map(({ agent }) => agent.id)
    }
  })

  test('a repository without a Paseo project is refused with exit 5 and nothing is created', async () => {
    const unknownRepo = makeRepo('unknown')
    const tree = addWorktree(unknownRepo, 'tree')
    const before = await snapshot()

    const run = await runExecutor({ worktree: tree })
    const after = await snapshot()

    expect(run.code).toBe(5)
    expect(run.stderr).toContain(`Paseo project choice needed: no Paseo project has the main checkout ${unknownRepo} as its root`)
    expect(after).toEqual(before)
  }, 60_000)

  function makeRepo(name: string): string {
    const dir = join(layout.work, name)
    mkdirSync(dir)
    git(['init', '-q', dir])
    git(['-C', dir, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'])

    return dir
  }

  function addWorktree(main: string, name: string): string {
    const dir = join(layout.work, `${main.split('/').at(-1)}-${name}`)
    git(['-C', main, 'worktree', 'add', '-q', '--detach', dir])

    return dir
  }

  function scriptEnv(): NodeJS.ProcessEnv {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !SCRIPT_ENV_DENYLIST.test(key)))

    return { ...inherited, PASEO_LISTEN: paseo.listen, HEAVY_DIR: layout.heavy }
  }

  async function runExecutor({
    worktree,
    provider = MOCK_PROVIDER,
    onSpawn,
    env = {},
  }: {
    worktree: string
    provider?: string
    env?: Record<string, string>
    onSpawn?: (child: { kill: (signal: NodeJS.Signals) => void }) => void
  }): Promise<ExecutorRun> {
    const child = Bun.spawn(
      ['bun', START_EXECUTOR, '--worktree', worktree, '--provider', provider, '--thinking', 'high', '--mode', 'load-test', '--title', 'e2e executor', '--brief', '-'],
      { env: { ...scriptEnv(), ...env }, stdin: new Blob(['synthetic executor brief']), stdout: 'pipe', stderr: 'pipe' },
    )
    onSpawn?.(child)
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])

    return { code, stdout, stderr, started: code === 0 ? JSON.parse(stdout) : null }
  }

  async function placeReviewer(worktree: string): Promise<string | null> {
    const input = {
      session: { api: paseo.api },
      worktree,
      projectId: null,
      ownWorkspaceId: null,
      callerAgentId: null,
      lockDir: openReviewPool({ env: { HEAVY_DIR: layout.heavy }, uid: userInfo().uid }),
      deadline: Date.now() + 60_000,
      role: AgentRole.Reviewer,
    }

    return withPaseoWorkspace(input, async ({ createAgent }) => {
      const agent = await createAgent({
        config: { provider: MOCK_PROVIDER, modeId: 'load-test' },
        env: { AGENT_HARNESS_CHILD: 'reviewer' },
        title: 'e2e reviewer',
        prompt: 'synthetic review brief',
      })

      return (await paseo.client.fetchAgent(agent.id))?.agent.workspaceId ?? null
    })
  }

  function paseoCli(args: string[]) {
    return Bun.spawnSync([PASEO_CLI, ...args, '--host', paseo.listen], { env: paseo.env, stdout: 'pipe', stderr: 'pipe' })
  }

  async function snapshot(): Promise<Snapshot> {
    const { projects } = await paseo.api.projects.list()

    return {
      projects: projects.map((project) => ({ id: project.projectId, root: project.projectRootPath })).sort((a, b) => a.id.localeCompare(b.id)),
      visible: (await listWorkspaces(false)).map(({ id }) => id).sort(),
      all: (await listWorkspaces(true))
        .filter((workspace) => !workspace.archivingAt)
        .map((workspace) => ({ id: workspace.id, projectId: workspace.projectId, cwd: workspace.workspaceDirectory ?? null, background: workspace.background === true }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    }
  }

  async function listWorkspaces(includeBackground: boolean) {
    const entries: Awaited<ReturnType<IsolatedPaseo['api']['workspaces']['list']>>['entries'] = []
    let cursor: string | undefined
    do {
      const page = await paseo.api.workspaces.list({ includeBackground, page: { limit: 200, ...(cursor ? { cursor } : {}) } })
      entries.push(...page.entries)
      cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined
    } while (cursor !== undefined)

    return entries
  }

  async function countAgents(): Promise<number> {
    const page = await paseo.api.agents.list({ includeBackground: true, filter: { includeArchived: true, includeBackground: true }, page: { limit: 200 } })

    return page.entries.length
  }

  async function agentEnvMarker(agentId: string): Promise<string | null> {
    const [record] = await Array.fromAsync(new Bun.Glob(`agents/*/${agentId}.json`).scan({ cwd: layout.paseoHome, absolute: true }))
    if (record === undefined) return null
    const { launchEnv } = (await Bun.file(record).json()) as { launchEnv?: Record<string, string> }

    return launchEnv?.AGENT_HARNESS_CHILD ?? null
  }

  function report(scenario: string, before: Snapshot, after: Snapshot) {
    const line = (snap: Snapshot) => `projects=${snap.projects.length} visible=${snap.visible.length} active=${snap.all.length}`
    process.stdout.write(`[e2e] ${scenario}: ${line(before)} -> ${line(after)}\n`)
    for (const row of after.all.filter(({ id }) => !before.all.some((old) => old.id === id))) {
      process.stdout.write(`[e2e]   + ${row.id} project=${row.projectId === projectId ? 'repository' : row.projectId} cwd=${row.cwd} hidden=${row.background}\n`)
    }
  }
})

function git(args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())

  return result.stdout.toString().trim()
}
