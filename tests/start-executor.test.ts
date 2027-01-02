import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { withPaseoWorkspace } from '../.apm/skills/review-cycle/scripts/paseo-workspace'
import { ReviewerExit } from '../.apm/skills/review-cycle/scripts/reviewer-exit'
import { AgentRole } from '../.apm/skills/review-cycle/scripts/agent-role'
import { readCaller, resolveCallerAgentId } from '../.apm/skills/review-cycle/scripts/paseo-session'
import { type ExecutorLaunch, START_TIME_UP, startExecutor } from '../.apm/skills/review-cycle/scripts/start-executor'
import { type FakePlacement, type FakeWorkspaces, fakeWorkspaces, workspaceAt } from './fixtures/fake-paseo-workspaces'

const script = resolve(import.meta.dir, '..', '.apm', 'skills', 'review-cycle', 'scripts', 'start-executor.ts')

describe('startExecutor', () => {
  let dir: string
  let lockDir: string
  let repo: string
  let worktreeDir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'start-executor-'))
    lockDir = join(dir, 'locks')
    mkdirSync(lockDir)
    repo = join(dir, 'repo')
    worktreeDir = join(dir, 'wt')
    git(['init', '-q', repo])
    git(['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
    git(['-C', repo, 'worktree', 'add', '-q', '--detach', worktreeDir])
    spyOn(process.stderr, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    mock.restore()
    rmSync(dir, { recursive: true, force: true })
  })

  function fakeRepo(placement: FakePlacement = {}) {
    return fakeWorkspaces({ projects: [{ projectId: 'prj_main', projectRootPath: repo }], ...placement })
  }

  function codexLaunch(overrides: Partial<ExecutorLaunch> = {}): ExecutorLaunch {
    return { worktree: worktreeDir, provider: 'codex/gpt-6.2-sol', mode: 'auto-review', thinking: 'high', title: 'executor', projectId: null, ...overrides }
  }

  function start(fake: FakeWorkspaces, launch = codexLaunch(), caller: { ownWorkspaceId?: string | null; callerAgentId?: string | null } = {}) {
    return startExecutor({ session: fake.session, launch, prompt: 'brief', lockDir, ownWorkspaceId: caller.ownWorkspaceId ?? null, callerAgentId: caller.callerAgentId ?? null })
  }

  test('a Codex executor keeps its model, thinking, mode, child marker, title and caller and lands in the hidden workspace of the tree', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(repo, 'wks_orchestrator'), { ...workspaceAt(worktreeDir, 'wks_hidden'), background: true }] })

    const started = await start(fake, codexLaunch(), { ownWorkspaceId: 'wks_orchestrator', callerAgentId: 'agent-orchestrator' })

    expect(fake.agentCreates).toEqual([
      {
        config: { provider: 'codex/gpt-6.2-sol', modeId: 'auto-review', thinkingOptionId: 'high' },
        env: { AGENT_HARNESS_CHILD: 'executor' },
        title: 'executor',
        prompt: 'brief',
        background: true,
        parent: 'agent-orchestrator',
      },
    ])
    expect(started).toEqual({ agentId: 'agent-1', status: 'running', provider: 'codex/gpt-6.2-sol', cwd: worktreeDir, title: 'executor', workspaceId: 'wks_hidden' })
    expect(fake.workspaceCreates).toEqual([])
  })

  test('a Claude executor without mode, thinking or title runs as the general-purpose agent with its provider and the child marker', async () => {
    const fake = fakeRepo()

    await start(fake, codexLaunch({ provider: 'claude/claude-opus-5-5', mode: null, thinking: null, title: null }))

    const config = { provider: 'claude/claude-opus-5-5', options: { extraArgs: { agent: 'general-purpose' } } }
    expect(fake.agentCreates).toEqual([{ config, env: { AGENT_HARNESS_CHILD: 'executor' }, prompt: 'brief', background: true }])
    expect(fake.workspaceCreates).toEqual([{ source: { kind: 'directory', path: worktreeDir, projectId: 'prj_main' }, background: true }])
  })

  test('the current workspace on the tree in the right project wins over others on the same tree', async () => {
    const fake = fakeRepo({ workspaces: [workspaceAt(worktreeDir, 'wks_first'), workspaceAt(worktreeDir, 'wks_current')] })

    const started = await start(fake, codexLaunch(), { ownWorkspaceId: 'wks_current' })

    expect(started.workspaceId).toBe('wks_current')
  })

  test('an executor that fails to start leaves no workspace behind, and a retry creates exactly one', async () => {
    const fake = fakeRepo({ agentErrors: [new Error('spawn codex ENOENT')] })

    const failed = await start(fake).catch((error: unknown) => error)
    const retried = await start(fake)
    const again = await start(fake)

    expect((failed as Error).message).toBe('spawn codex ENOENT')
    expect(fake.archivedWorkspaces).toEqual(['wks_created_1'])
    expect([retried.workspaceId, again.workspaceId, fake.workspaceCreates.length]).toEqual(['wks_created_2', 'wks_created_2', 2])
  })

  test('an executor and reviewers started at the same time on a new tree share one created workspace', async () => {
    const fake = fakeRepo()
    const reviewer = () =>
      withPaseoWorkspace(
        {
          session: fake.session,
          worktree: worktreeDir,
          projectId: null,
          ownWorkspaceId: null,
          callerAgentId: null,
          lockDir,
          deadline: Date.now() + 60_000,
          role: AgentRole.Reviewer,
        },
        ({ createAgent }) => createAgent({ config: { provider: 'claude/x' } }),
      )

    await Promise.all([start(fake), reviewer(), start(fake), reviewer()])

    expect([fake.workspaceCreates.length, new Set(fake.placedIn)]).toEqual([1, new Set(['wks_created_1'])])
  })

  test('an unknown project refuses the start as a setup error without creating anything', async () => {
    const fake = fakeWorkspaces({ projects: [{ projectId: 'prj_worktree', projectRootPath: worktreeDir }] })

    const error = await start(fake).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ReviewerExit)
    expect((error as ReviewerExit).code).toBe(5)
    expect((error as ReviewerExit).message).toStartWith(`Paseo project choice needed: no Paseo project has the main checkout ${realpathSync(repo)} as its root`)
    expect([fake.workspaceCreates, fake.agentCreates]).toEqual([[], []])
  })

  test('a start whose deadline has passed creates no agent and discards the workspace it created', async () => {
    const fake = fakeRepo()

    const error = await startExecutor({
      session: fake.session,
      launch: codexLaunch(),
      prompt: 'brief',
      lockDir,
      ownWorkspaceId: null,
      callerAgentId: null,
      deadline: Date.now(),
    }).catch((caught: unknown) => caught)

    expect([(error as ReviewerExit).code, (error as ReviewerExit).message]).toEqual([1, START_TIME_UP])
    expect([fake.agentCreates, fake.archivedWorkspaces]).toEqual([[], ['wks_created_1']])
  })
})

describe('resolveCallerAgentId', () => {
  const daemonWith = (known: string | null) => ({
    fetchAgent: async (id: string) => (known === id ? { agent: { id } } : null),
  })

  test('a caller the daemon knows is passed on, an unknown or empty one is dropped', async () => {
    const known = daemonWith('agent-1') as unknown as Parameters<typeof resolveCallerAgentId>[0]['daemon']
    const failing = { fetchAgent: async () => Promise.reject(new Error('gone')) } as unknown as Parameters<typeof resolveCallerAgentId>[0]['daemon']

    expect(
      await Promise.all([
        resolveCallerAgentId({ daemon: known, agentId: 'agent-1' }),
        resolveCallerAgentId({ daemon: known, agentId: 'agent-2' }),
        resolveCallerAgentId({ daemon: known, agentId: '  ' }),
        resolveCallerAgentId({ daemon: known, agentId: undefined }),
        resolveCallerAgentId({ daemon: failing, agentId: 'agent-1' }),
      ]),
    ).toEqual(['agent-1', null, null, null, null])
  })
})

test('an archived caller counts as stale and is dropped, also for readCaller', async () => {
  const daemon = {
    fetchAgent: async (id: string) => ({ agent: { id, archivedAt: id === 'agent-archived' ? '2026-12-19T05:44:26.997Z' : null } }),
  } as unknown as Parameters<typeof resolveCallerAgentId>[0]['daemon']

  expect(
    await Promise.all([
      resolveCallerAgentId({ daemon, agentId: 'agent-archived' }),
      resolveCallerAgentId({ daemon, agentId: 'agent-live' }),
      readCaller({ daemon, env: { PASEO_WORKSPACE_ID: 'wks_1', PASEO_AGENT_ID: 'agent-archived' } }),
    ]),
  ).toEqual([null, 'agent-live', { ownWorkspaceId: 'wks_1', callerAgentId: null }])
})

describe('readCaller', () => {
  test('both scripts read the current workspace and keep only a caller agent the daemon knows', async () => {
    const daemon = { fetchAgent: async (id: string) => (id === 'agent-1' ? { agent: { id } } : null) } as unknown as Parameters<typeof readCaller>[0]['daemon']

    expect(
      await Promise.all([
        readCaller({ daemon, env: { PASEO_WORKSPACE_ID: 'wks_1', PASEO_AGENT_ID: 'agent-1' } }),
        readCaller({ daemon, env: { PASEO_WORKSPACE_ID: ' ', PASEO_AGENT_ID: 'agent-stale' } }),
        readCaller({ daemon, env: {} }),
      ]),
    ).toEqual([
      { ownWorkspaceId: 'wks_1', callerAgentId: 'agent-1' },
      { ownWorkspaceId: null, callerAgentId: null },
      { ownWorkspaceId: null, callerAgentId: null },
    ])
  })
})

describe('start-executor.ts command line', () => {
  test('an unusable lock directory exits 5 and is named as the workspace lock directory', () => {
    const result = Bun.spawnSync(['bun', script, '--worktree', tmpdir(), '--provider', 'codex/x', '--brief', '-'], {
      stdin: new Blob(['brief']),
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, PASEO_LISTEN: '127.0.0.1:1', HEAVY_DIR: 'relative/heavy' },
    })

    expect([result.exitCode, result.stderr.toString()]).toEqual([
      5,
      'workspace lock directory relative/heavy is unusable: needs an absolute path without //, . and ..\n',
    ])
  })

  test('missing required options exit 2 with the usage before any connection', () => {
    const result = Bun.spawnSync(['bun', script, '--worktree', '/tmp'], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PASEO_LISTEN: '127.0.0.1:1' } })

    expect(result.exitCode).toBe(2)
    expect(result.stderr.toString()).toContain('--worktree, --provider and --brief are required\nusage: start-executor.ts')
  })

  test('a relative tree path exits 2', () => {
    const result = Bun.spawnSync(['bun', script, '--worktree', 'wt', '--provider', 'codex/x', '--brief', '-'], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, PASEO_LISTEN: '127.0.0.1:1' },
    })

    expect([result.exitCode, result.stderr.toString()]).toEqual([2, '--worktree must be an existing absolute path: wt\n'])
  })
})

function git(args: string[]) {
  const result = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
}
