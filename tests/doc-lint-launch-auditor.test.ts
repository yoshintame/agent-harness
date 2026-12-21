import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { DEFAULT_MODEL, daemonUrl, Exit, launchAuditor, type LaunchInput, type LaunchSession, Refusal } from '../.apm/skills/doc-lint/scripts/launch-auditor'

const script = resolve(import.meta.dir, '..', '.apm', 'skills', 'doc-lint', 'scripts', 'launch-auditor.ts')

let dir: string
let repo: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'launch-auditor-'))
  repo = join(dir, 'repo')
  Bun.spawnSync(['mkdir', repo])
})

afterEach(() => rmSync(dir, { force: true, recursive: true }))

type Workspace = { id: string; projectId: string; workspaceDirectory: string; archivingAt?: string | null }

interface MockState {
  serverId: string | null
  version: string | null
  provider: { provider: string; enabled: boolean; status: string; models?: { id: string; aliases?: string[] }[] }
  ready: MockState['provider'] | 'timeout'
  afterTimeout: MockState['provider'] | null
  waits: number
  snapshots: number
  parent: { status: string; archivedAt?: string | null } | null
  pages: Workspace[][]
  created: { workspaceId: string; options: Record<string, unknown> }[]
}

function mock(overrides: Partial<MockState> = {}): { session: LaunchSession; state: MockState } {
  const state: MockState = {
    serverId: 'srv-local',
    version: '0.22.1',
    provider: { provider: 'claude', enabled: true, status: 'ready', models: [{ id: DEFAULT_MODEL }, { id: 'claude-sonnet-5' }] },
    ready: { provider: 'claude', enabled: true, status: 'ready', models: [{ id: DEFAULT_MODEL }] },
    afterTimeout: null,
    waits: 0,
    snapshots: 0,
    parent: { status: 'running', archivedAt: null },
    pages: [[{ id: 'ws-other', projectId: 'p1', workspaceDirectory: '/elsewhere' }], [{ id: 'ws-repo', projectId: 'p1', workspaceDirectory: repo }]],
    created: [],
    ...overrides,
  }
  const session = {
    serverId: state.serverId,
    version: state.version,
    api: {
      providers: {
        snapshot: async () => {
          state.snapshots++
          return { entries: [state.snapshots > 1 && state.afterTimeout ? state.afterTimeout : state.provider] }
        },
        waitForReady: async ({ timeoutMs }: { timeoutMs: number }) => {
          state.waits++
          expect(timeoutMs).toBeGreaterThan(0)
          if (state.ready === 'timeout') throw new Error('timed out')
          return { entries: [state.ready] }
        },
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => (state.parent === null ? null : { agent: { id, ...state.parent }, project: null }),
        }),
      },
      workspaces: {
        list: async ({ page }: { page?: { cursor?: string } }) => {
          const index = Number(page?.cursor ?? 0)
          const hasMore = index + 1 < state.pages.length
          return { entries: state.pages[index] ?? [], pageInfo: { hasMore, nextCursor: hasMore ? String(index + 1) : null } }
        },
        ref: (workspace: Workspace) => ({
          agents: {
            create: async (options: Record<string, unknown>) => {
              state.created.push({ workspaceId: workspace.id, options })
              return { id: 'agent-new' }
            },
          },
        }),
      },
    },
  } as unknown as LaunchSession
  return { session, state }
}

function input(overrides: Partial<LaunchInput> = {}): LaunchInput {
  return {
    repo,
    serverId: 'srv-local',
    parentId: 'orchestrator-1',
    workspaceId: null,
    model: null,
    sha: 'abcdef1234567890',
    target: repo,
    brief: 'Audit these docs.',
    ...overrides,
  }
}

test('creates one hidden read-only Opus agent under the parent on the matching workspace', async () => {
  const { session, state } = mock()
  const result = await launchAuditor(session, input())
  expect(result).toEqual({
    agentId: 'agent-new',
    serverId: 'srv-local',
    workspaceId: 'ws-repo',
    model: DEFAULT_MODEL,
    parentId: 'orchestrator-1',
    sha: 'abcdef1234567890',
    target: repo,
  })
  expect(state.created).toHaveLength(1)
  const { options } = state.created[0]
  expect(options).toMatchObject({
    parent: 'orchestrator-1',
    background: true,
    env: { AGENT_HARNESS_CHILD: '1' },
    title: 'doc-lint abcdef1',
    prompt: 'Audit these docs.',
    config: {
      provider: `claude/${DEFAULT_MODEL}`,
      modeId: 'default',
      options: {
        extraArgs: { 'permission-mode': 'dontAsk', agent: 'general-purpose', 'strict-mcp-config': null, 'mcp-config': '{"mcpServers":{}}' },
        settings: {
          permissions: { allow: ['Read(//tmp/**)', 'Read(//private/tmp/**)'] },
          sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { denyWrite: [repo, '~'] } },
        },
      },
    },
  })
  const denied = (options.config as { options: { disallowedTools: string[]; settings: { permissions: { deny: string[] } } } }).options
  for (const tool of ['Edit', 'Write', 'NotebookEdit', 'Agent']) {
    expect(denied.disallowedTools).toContain(tool)
    expect(denied.settings.permissions.deny).toContain(tool)
  }
  expect(options).not.toHaveProperty('cwd')
})

test('a workspace reached through a symlinked path still matches the real repo', async () => {
  const link = join(dir, 'link')
  symlinkSync(repo, link)
  const { session, state } = mock({ pages: [[{ id: 'ws-link', projectId: 'p1', workspaceDirectory: link }]] })
  expect((await launchAuditor(session, input())).workspaceId).toBe('ws-link')
  expect(state.created).toHaveLength(1)
})

const refusals: [string, () => Partial<MockState>, Partial<LaunchInput>, string][] = [
  ['another daemon', () => ({ serverId: 'srv-remote' }), {}, 'serverId srv-remote'],
  ['an unknown daemon version', () => ({ version: null }), {}, 'does not match SDK'],
  ['an older daemon', () => ({ version: '0.21.0' }), {}, 'does not match SDK'],
  ['another major version', () => ({ version: '1.0.0' }), {}, 'does not match SDK'],
  ['claude in error', () => ({ provider: { provider: 'claude', enabled: true, status: 'error', models: [{ id: DEFAULT_MODEL }] } }), {}, 'not ready'],
  ['claude disabled', () => ({ provider: { provider: 'claude', enabled: false, status: 'ready', models: [{ id: DEFAULT_MODEL }] } }), {}, 'not ready'],
  ['a model outside the catalog', () => ({ provider: { provider: 'claude', enabled: true, status: 'ready', models: [{ id: 'claude-opus-4' }] } }), {}, 'Opus offered: claude-opus-4'],
  ['a non-Opus model', () => ({}), { model: 'claude-sonnet-5' }, 'not a Claude Opus model'],
  ['claude still loading after the wait', () => ({ provider: { provider: 'claude', enabled: true, status: 'loading' }, ready: { provider: 'claude', enabled: true, status: 'loading' } }), {}, 'not ready'],
  ['a timed out provider wait with claude still loading', () => ({ provider: { provider: 'claude', enabled: true, status: 'loading', models: [{ id: DEFAULT_MODEL }] }, ready: 'timeout' }), {}, 'not ready'],
  ['a timed out wait with a fresh claude that lacks Opus', () => ({ provider: { provider: 'claude', enabled: true, status: 'loading' }, ready: 'timeout', afterTimeout: { provider: 'claude', enabled: true, status: 'ready', models: [{ id: 'claude-sonnet-5' }] } }), {}, 'Opus offered: none'],
  ['a missing target', () => ({}), { target: '/nonexistent/doc' }, 'does not exist'],
  ['a missing parent', () => ({ parent: null }), {}, 'not a live Paseo agent'],
  ['an archived parent', () => ({ parent: { status: 'idle', archivedAt: '2026-12-01' } }), {}, 'not a live Paseo agent'],
  ['a closed parent', () => ({ parent: { status: 'closed' } }), {}, 'not a live Paseo agent'],
  ['no workspace on the repo', () => ({ pages: [[{ id: 'ws-other', projectId: 'p1', workspaceDirectory: '/elsewhere' }]] }), {}, 'none created'],
  ['an archiving workspace', () => ({ pages: [[{ id: 'ws-repo', projectId: 'p1', workspaceDirectory: repo, archivingAt: 'now' }]] }), {}, 'none created'],
  ['several workspaces', () => ({ pages: [[{ id: 'ws-a', projectId: 'p1', workspaceDirectory: repo }, { id: 'ws-b', projectId: 'p2', workspaceDirectory: repo }]] }), {}, 'ws-a (project p1), ws-b (project p2)'],
  ['a workspace on another path', () => ({}), { workspaceId: 'ws-other' }, 'is not on'],
]

for (const [name, state, overrides, message] of refusals) {
  test(`refuses ${name} without creating an agent`, async () => {
    const { session, state: after } = mock(state())
    const attempt = launchAuditor(session, input(overrides))
    await expect(attempt).rejects.toBeInstanceOf(Refusal)
    await expect(attempt).rejects.toThrow(message)
    expect(after.created).toHaveLength(0)
  })
}

test('an explicit workspace picks one of several matches', async () => {
  const { session, state } = mock({ pages: [[{ id: 'ws-a', projectId: 'p1', workspaceDirectory: repo }, { id: 'ws-b', projectId: 'p2', workspaceDirectory: repo }]] })
  expect((await launchAuditor(session, input({ workspaceId: 'ws-b' }))).workspaceId).toBe('ws-b')
  expect(state.created[0].workspaceId).toBe('ws-b')
})

test('a creation error propagates as a failure, not a refusal', async () => {
  const { session } = mock()
  ;(session.api.workspaces as unknown as { ref: () => unknown }).ref = () => ({ agents: { create: async () => Promise.reject(new Error('boom')) } })
  const attempt = launchAuditor(session, input())
  await expect(attempt).rejects.toThrow('boom')
  await expect(attempt).rejects.not.toBeInstanceOf(Refusal)
})

test('only loopback daemon addresses are accepted', () => {
  expect(daemonUrl(undefined)).toBe('ws://127.0.0.1:6767/ws')
  expect(daemonUrl('localhost:7000')).toBe('ws://localhost:7000/ws')
  expect(daemonUrl('[::1]:6767')).toBe('ws://[::1]:6767/ws')
  expect(() => daemonUrl('10.0.0.5:6767')).toThrow(Refusal)
  expect(() => daemonUrl('example.com:6767')).toThrow(Refusal)
})

test('the CLI refuses a remote PASEO_LISTEN before connecting and rejects bad usage', () => {
  const args = ['--repo', repo, '--server-id', 's', '--parent', 'p', '--sha', 'abc', '--target', '/tmp/x']
  const remote = Bun.spawnSync(['bun', script, ...args], { stdin: Buffer.from('brief'), env: { ...process.env, PASEO_LISTEN: '10.0.0.5:6767' }, stderr: 'pipe' })
  expect(remote.exitCode).toBe(Exit.Refused)
  expect(remote.stderr.toString()).toContain('nothing sent')
  const empty = Bun.spawnSync(['bun', script, ...args], { stdin: Buffer.from(' '), stderr: 'pipe' })
  expect(empty.exitCode).toBe(Exit.Usage)
  const missing = Bun.spawnSync(['bun', script, '--repo', repo], { stdin: Buffer.from('brief'), stderr: 'pipe' })
  expect(missing.exitCode).toBe(Exit.Usage)
})

test('a loading claude provider is awaited once, then checked', async () => {
  const { session, state } = mock({ provider: { provider: 'claude', enabled: true, status: 'loading' } })
  expect((await launchAuditor(session, input())).model).toBe(DEFAULT_MODEL)
  expect(state.waits).toBe(1)
  const ready = mock()
  await launchAuditor(ready.session, input())
  expect(ready.state.waits).toBe(0)
})

test('a manual file target needs no SHA and is titled by its name', async () => {
  const file = join(repo, 'оплата счёта.md')
  writeFileSync(file, '# doc\n')
  const { session, state } = mock()
  const result = await launchAuditor(session, input({ sha: null, target: file }))
  expect(result).toMatchObject({ sha: null, target: file })
  expect(state.created[0].options.title).toBe('doc-lint оплата счёта.md')
})

test('a snapshot target requires the SHA it was taken at', async () => {
  const sha = 'abcdef1234567890abcdef1234567890abcdef12'
  const snapshot = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), `doc-lint-${sha.slice(0, 12)}-`))
  try {
    for (const bad of [null, 'f'.repeat(40)]) {
      const { session, state } = mock()
      await expect(launchAuditor(session, input({ sha: bad, target: snapshot }))).rejects.toThrow('needs the --sha')
      expect(state.created).toHaveLength(0)
    }
    const { session, state } = mock()
    expect((await launchAuditor(session, input({ sha, target: snapshot }))).target).toBe(snapshot)
    expect(state.created[0].options.title).toBe('doc-lint abcdef1')
  } finally {
    rmSync(snapshot, { force: true, recursive: true })
  }
})

test('a relative target is a usage error', () => {
  const result = Bun.spawnSync(['bun', script, '--repo', repo, '--server-id', 's', '--parent', 'p', '--target', 'docs'], { stdin: Buffer.from('brief'), stderr: 'pipe' })
  expect(result.exitCode).toBe(Exit.Usage)
  expect(result.stderr.toString()).toContain('absolute')
})

test('a wait that times out on another provider rereads one snapshot and launches on a fresh ready claude', async () => {
  const { session, state } = mock({
    provider: { provider: 'claude', enabled: true, status: 'loading' },
    ready: 'timeout',
    afterTimeout: { provider: 'claude', enabled: true, status: 'ready', models: [{ id: DEFAULT_MODEL }] },
  })
  expect((await launchAuditor(session, input())).model).toBe(DEFAULT_MODEL)
  expect(state.waits).toBe(1)
  expect(state.snapshots).toBe(2)
  expect(state.created).toHaveLength(1)
})
