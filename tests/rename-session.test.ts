import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const script = resolve(
  import.meta.dir,
  '..',
  '.apm',
  'skills',
  'rename-session',
  'scripts',
  'append-custom-title.ts',
)
const workspaceScript = resolve(
  import.meta.dir,
  '..',
  '.apm',
  'skills',
  'rename-workspace',
  'scripts',
  'rename-workspace.ts',
)
const fakeWebSocket = resolve(
  import.meta.dir,
  'fixtures',
  'fake-paseo-websocket.ts',
)

let cwd: string
let home: string
let bin: string
let calls: string

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'rename-session-cwd-'))
  home = mkdtempSync(join(tmpdir(), 'rename-session-home-'))
  bin = join(home, 'bin')
  calls = join(home, 'calls.jsonl')
  mkdirSync(bin)
})

afterEach(() => {
  rmSync(cwd, { force: true, recursive: true })
  rmSync(home, { force: true, recursive: true })
})

test('rejects a slug with a retired session type prefix', () => {
  writeClaudeSession('claude-1', '{"type":"user"}\n')
  const result = run(['impl/rename-session-backends'], {
    CLAUDE_CODE_SESSION_ID: 'claude-1',
  })

  expect(result.success).toBe(false)
  expect(result.stderr).toContain('session type prefixes are retired')
})

test('rejects a one-word slug', () => {
  writeClaudeSession('claude-1', '{"type":"user"}\n')
  const result = run(['backends'], { CLAUDE_CODE_SESSION_ID: 'claude-1' })

  expect(result.success).toBe(false)
  expect(result.stderr).toContain('2-5 lowercase English words')
})

test('writes a continuation number given in one or two arguments', () => {
  const jsonl = writeClaudeSession('claude-1', '{"type":"user"}\n')

  const first = run(['test-task #2'], { CLAUDE_CODE_SESSION_ID: 'claude-1' })
  const second = run(['--status', 'paused', 'test-task', '#3'], { CLAUDE_CODE_SESSION_ID: 'claude-1' })

  expect(first.success, first.stderr).toBe(true)
  expect(first.stdout).toBe('(unnamed) → 🔴 test-task #2\n')
  expect(second.success, second.stderr).toBe(true)
  expect(second.stdout).toBe('🔴 test-task #2 → 🟡 test-task #3\n')
  expect(readFileSync(jsonl, 'utf8')).toContain('"customTitle":"🟡 test-task #3"')
})

test('rejects continuation number one', () => {
  writeClaudeSession('claude-1', '{"type":"user"}\n')
  const result = run(['test-task #1'], { CLAUDE_CODE_SESSION_ID: 'claude-1' })

  expect(result.success).toBe(false)
  expect(result.stderr).toContain('#2 or higher')
})

test('a status-only call keeps the current slug and continuation number', () => {
  const jsonl = writeClaudeSession(
    'claude-1',
    `${JSON.stringify({ type: 'custom-title', customTitle: '🔴 test-task #2' })}\n`,
  )

  const result = run(['--status', 'paused'], { CLAUDE_CODE_SESSION_ID: 'claude-1' })

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe('🔴 test-task #2 → 🟡 test-task #2\n')
  expect(readFileSync(jsonl, 'utf8')).toContain('"customTitle":"🟡 test-task #2"')
})

test('a status-only call keeps a legacy typed name', () => {
  writeClaudeSession(
    'claude-1',
    `${JSON.stringify({ type: 'custom-title', customTitle: '🟡 impl/old-style-name' })}\n`,
  )

  const result = run(['--status', 'active'], { CLAUDE_CODE_SESSION_ID: 'claude-1' })

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe('🟡 impl/old-style-name → 🔴 impl/old-style-name\n')
})

test('a status-only call reads the current Codex name from the session index', () => {
  writeCodexStub()
  mkdirSync(join(home, '.codex'), { recursive: true })
  writeFileSync(
    join(home, '.codex', 'session_index.jsonl'),
    `${JSON.stringify({ id: 'codex-thread-1', thread_name: '🟢 test-task' })}\n`,
  )

  const result = run(['--status', 'active'], { CODEX_THREAD_ID: 'codex-thread-1' })

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe('🟢 test-task → 🔴 test-task\n')
})

test('a status-only call fails for an unnamed session', () => {
  const jsonl = writeClaudeSession('claude-1', '{"type":"user"}\n')

  const result = run(['--status', 'paused'], { CLAUDE_CODE_SESSION_ID: 'claude-1' })

  expect(result.success).toBe(false)
  expect(result.stderr).toContain('has no name yet')
  expect(readFileSync(jsonl, 'utf8')).toBe('{"type":"user"}\n')
})

test('falls back to PASEO_AGENT_ID when no agent records the provider session yet', () => {
  writeCodexStub()
  writePaseoStub()
  writePaseoAgent({ workspaceId: 'wks-1' })
  writePaseoWorkspaces([{ title: 'kept-title', workspaceId: 'wks-1' }])

  const result = run(['--feature', 'other-feature', 'test-task'], {
    CODEX_THREAD_ID: 'codex-thread-1',
    PASEO_AGENT_ID: 'agent-1',
  })

  expect(result.success, result.stderr).toBe(true)
  expect(paseoCalls()).toEqual([['agent', 'update', 'agent-1', '--name', '🔴 test-task']])
})

test('appends a validated name to the exact Claude session JSONL', () => {
  const selected = writeClaudeSession('claude-selected', '{"type":"user"}\n')
  const other = writeClaudeSession(
    'claude-other',
    '{"type":"user","recent":true}\n',
  )

  const result = run(['--status', 'done', 'rename-session-backends'], {
    CLAUDE_CODE_SESSION_ID: 'claude-selected',
  })

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe('(unnamed) → 🟢 rename-session-backends\n')
  expect(readFileSync(selected, 'utf8')).toBe(
    '{"type":"user"}\n{"type":"custom-title","sessionId":"claude-selected","customTitle":"🟢 rename-session-backends"}\n',
  )
  expect(readFileSync(other, 'utf8')).toBe('{"type":"user","recent":true}\n')
})

test('renames the exact Codex thread through App Server without touching Claude JSONL', () => {
  writeCodexStub()
  const claudeJsonl = writeClaudeSession('claude-other', '{"type":"user"}\n')

  const result = run(['--status=paused', 'rename-session-contract'], {
    CODEX_THREAD_ID: 'codex-thread-1',
  })

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe('(unnamed) → 🟡 rename-session-contract\n')
  expect(readFileSync(claudeJsonl, 'utf8')).toBe('{"type":"user"}\n')
  const [call] = readCalls()
  expect(call.args).toEqual(['app-server', '--stdio'])
  expect(
    call.input
      .trim()
      .split('\n')
      .map((line: string) => JSON.parse(line)),
  ).toEqual([
    {
      id: 1,
      method: 'initialize',
      params: {
        capabilities: { experimentalApi: true },
        clientInfo: { name: 'rename-session', version: '0.1.0' },
      },
    },
    {
      id: 2,
      method: 'thread/name/set',
      params: {
        name: '🟡 rename-session-contract',
        threadId: 'codex-thread-1',
      },
    },
  ])
})

test('fails closed when neither provider session ID exists', () => {
  const jsonl = writeClaudeSession('recent-session', '{"type":"user"}\n')

  const result = run(['rename-session-backends'])

  expect(result.success).toBe(false)
  expect(result.stderr).toContain(
    'neither CODEX_THREAD_ID nor CLAUDE_CODE_SESSION_ID is set',
  )
  expect(readFileSync(jsonl, 'utf8')).toBe('{"type":"user"}\n')
})

test('fails closed when both provider session IDs exist', () => {
  writeCodexStub()
  const jsonl = writeClaudeSession('claude-1', '{"type":"user"}\n')

  const result = run(['rename-session-backends'], {
    CLAUDE_CODE_SESSION_ID: 'claude-1',
    CODEX_THREAD_ID: 'codex-thread-1',
  })

  expect(result.success).toBe(false)
  expect(result.stderr).toContain(
    'both CODEX_THREAD_ID and CLAUDE_CODE_SESSION_ID are set',
  )
  expect(readFileSync(jsonl, 'utf8')).toBe('{"type":"user"}\n')
  expect(existsSync(calls)).toBe(false)
})

test('renames the matching Paseo agent and seeds an untitled workspace', () => {
  writeCodexStub()
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'codex-thread-1', workspaceId: 'wks-1' })
  writePaseoWorkspaces([{ title: null, workspaceId: 'wks-1' }])

  const result = run(
    [
      '--feature',
      'multiprovider-session-naming',
      'rename-session-backends',
    ],
    { CODEX_THREAD_ID: 'codex-thread-1' },
  )

  expect(result.success, result.stderr).toBe(true)
  expect(paseoCalls()).toEqual([
    ['agent', 'update', 'agent-1', '--name', '🔴 rename-session-backends'],
    ['workspace', 'rename', 'wks-1', 'multiprovider-session-naming'],
  ])
})

test('does not overwrite an existing Paseo workspace title', () => {
  writeCodexStub()
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'codex-thread-1', workspaceId: 'wks-1' })
  writePaseoWorkspaces([{ title: '🔴 existing-feature', workspaceId: 'wks-1' }])

  const result = run(
    ['--feature', 'replacement-feature', 'rename-session-backends'],
    {
      CODEX_THREAD_ID: 'codex-thread-1',
    },
  )

  expect(result.success, result.stderr).toBe(true)
  expect(paseoCalls()).toEqual([
    [
      'agent',
      'update',
      'agent-1',
      '--name',
      '🔴 rename-session-backends',
    ],
  ])
})

test('matches a Paseo agent by runtime session ID when nativeHandle is absent', () => {
  writeCodexStub()
  writePaseoStub()
  writePaseoAgent({ runtimeSessionId: 'codex-thread-1', workspaceId: 'wks-1' })
  writePaseoWorkspaces([{ title: null, workspaceId: 'wks-1' }])

  const result = run(['rename-session-backends'], {
    CODEX_THREAD_ID: 'codex-thread-1',
  })

  expect(result.success, result.stderr).toBe(true)
  expect(paseoCalls()).toEqual([
    ['agent', 'update', 'agent-1', '--name', '🔴 rename-session-backends'],
  ])
})

test('keeps a successful provider rename when Paseo commands fail', () => {
  writeCodexStub()
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'codex-thread-1', workspaceId: 'wks-1' })
  writePaseoWorkspaces([{ title: null, workspaceId: 'wks-1' }])

  const result = run(
    [
      '--feature',
      'multiprovider-session-naming',
      'rename-session-backends',
    ],
    { CODEX_THREAD_ID: 'codex-thread-1', TEST_FAIL_PASEO: '1' },
  )

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe('(unnamed) → 🔴 rename-session-backends\n')
  expect(paseoCalls()).toHaveLength(2)
})

test('a status change gives the session the name of a tab renamed by hand in Paseo', () => {
  const jsonl = writeClaudeSession('claude-1', `${JSON.stringify({ type: 'custom-title', customTitle: '🔴 old-task-name' })}\n`)
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'claude-1', title: 'Git workflow', workspaceId: 'wks-1' })

  const result = run(['--status', 'paused'], { CLAUDE_CODE_SESSION_ID: 'claude-1' })

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe('🔴 old-task-name → 🟡 Git workflow\n')
  expect(claudeTitles(jsonl)).toEqual(['🔴 old-task-name', '🟡 Git workflow'])
  expect(paseoCalls()).toEqual([['agent', 'update', 'agent-1', '--name', '🟡 Git workflow']])
})

test('a status change gives a Codex thread the name of a tab renamed by hand, even when Paseo commands fail', () => {
  writeCodexStub()
  mkdirSync(join(home, '.codex'), { recursive: true })
  writeFileSync(
    join(home, '.codex', 'session_index.jsonl'),
    `${JSON.stringify({ id: 'codex-thread-1', thread_name: '🔴 old-task-name' })}\n`,
  )
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'codex-thread-1', title: '🔴 git-workflow', workspaceId: 'wks-1' })

  const result = run(['--status', 'paused'], { CODEX_THREAD_ID: 'codex-thread-1', TEST_FAIL_PASEO: '1' })

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe('🔴 old-task-name → 🟡 git-workflow\n')
  const [codexCall] = readCalls()
  expect(JSON.parse(codexCall?.input?.trim().split('\n')[1] ?? '')).toEqual({
    id: 2,
    method: 'thread/name/set',
    params: { name: '🟡 git-workflow', threadId: 'codex-thread-1' },
  })
  expect(paseoCalls()).toEqual([['agent', 'update', 'agent-1', '--name', '🟡 git-workflow']])
})

test.each([
  ['test-task', 'test-task (fork)'],
  ['test-task (fork)', 'test-task (fork) (fork)'],
])('a fork keeps its own name next to the tab %s', (tab, session) => {
  const jsonl = writeClaudeSession('claude-1', `${JSON.stringify({ type: 'custom-title', customTitle: `🔴 ${session}` })}\n`)
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'claude-1', title: `🔴 ${tab}`, workspaceId: 'wks-1' })

  const result = run(['--status', 'paused'], { CLAUDE_CODE_SESSION_ID: 'claude-1' })

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe(`🔴 ${session} → 🟡 ${session}\nPaseo tab keeps its own name: 🟡 ${tab}\n`)
  expect(claudeTitles(jsonl)).toEqual([`🔴 ${session}`, `🟡 ${session}`])
  expect(paseoCalls()).toEqual([['agent', 'update', 'agent-1', '--name', `🟡 ${tab}`]])
})

test('a tab title too long for a session name leaves the session name', () => {
  const longTitle = 'a'.repeat(79)
  const jsonl = writeClaudeSession('claude-1', `${JSON.stringify({ type: 'custom-title', customTitle: '🔴 old-task-name' })}\n`)
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'claude-1', title: longTitle, workspaceId: 'wks-1' })

  const result = run(['--status', 'paused'], { CLAUDE_CODE_SESSION_ID: 'claude-1' })

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe(`🔴 old-task-name → 🟡 old-task-name\nPaseo tab keeps its own name: 🟡 ${longTitle}\n`)
  expect(claudeTitles(jsonl)).toEqual(['🔴 old-task-name', '🟡 old-task-name'])
})

test.each([
  ['/catch-up по ci cd'],
  ['нужно релизнуть main, сделай тэг версии минор, запуш и зарел'],
])('a tab holding the text of the first prompt leaves the session name: %s', (title) => {
  const jsonl = writeClaudeSession('claude-1', `${JSON.stringify({ type: 'custom-title', customTitle: '🔴 old-task-name' })}\n`)
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'claude-1', title, workspaceId: 'wks-1' })

  const result = run(['--status', 'paused'], { CLAUDE_CODE_SESSION_ID: 'claude-1' })

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe(`🔴 old-task-name → 🟡 old-task-name\nPaseo tab keeps its own name: 🟡 ${title}\n`)
  expect(claudeTitles(jsonl)).toEqual(['🔴 old-task-name', '🟡 old-task-name'])
  expect(paseoCalls()).toEqual([['agent', 'update', 'agent-1', '--name', `🟡 ${title}`]])
})

test('an unnamed session takes the name of a tab renamed by hand', () => {
  const jsonl = writeClaudeSession('claude-1', '{"type":"user"}\n')
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'claude-1', title: 'git-workflow', workspaceId: 'wks-1' })

  const result = run(['--status', 'paused'], { CLAUDE_CODE_SESSION_ID: 'claude-1' })

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe('(unnamed) → 🟡 git-workflow\n')
  expect(claudeTitles(jsonl)).toEqual(['🟡 git-workflow'])
})

test('a tab title Paseo derived from the first prompt takes the session name on a status change', () => {
  const jsonl = writeClaudeSession('claude-1', `${JSON.stringify({ type: 'custom-title', customTitle: '🔴 old-task-name' })}\n`)
  const job = join(home, '.local', 'state', 'agent-harness', 'session-naming', 'claude-claude-1')
  mkdirSync(job, { recursive: true })
  writeFileSync(join(job, 'result.json'), JSON.stringify({ promptTitle: 'fix the login redirect' }))
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'claude-1', title: 'fix the login redirect', workspaceId: 'wks-1' })

  const result = run(['--status', 'paused'], { CLAUDE_CODE_SESSION_ID: 'claude-1' })

  expect(result.success, result.stderr).toBe(true)
  expect(claudeTitles(jsonl)).toEqual(['🔴 old-task-name', '🟡 old-task-name'])
  expect(paseoCalls()).toEqual([['agent', 'update', 'agent-1', '--name', '🟡 old-task-name']])
})

test.each([
  ['/catch-up login redirect', '$catch-up login redirect'],
  ['🔴 /catch-up login redirect', '$catch-up login redirect'],
  ['/catch-up', '$catch-up'],
])(
  'a Codex tab still holding the slash form of its first prompt takes the session name on a status change: %s',
  (title, promptTitle) => {
    writeCodexStub()
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(
      join(home, '.codex', 'session_index.jsonl'),
      `${JSON.stringify({ id: 'codex-thread-1', thread_name: '🔴 old-task-name' })}\n`,
    )
    const job = join(home, '.local', 'state', 'agent-harness', 'session-naming', 'codex-codex-thread-1')
    mkdirSync(job, { recursive: true })
    writeFileSync(join(job, 'result.json'), JSON.stringify({ promptTitle }))
    writePaseoStub()
    writePaseoAgent({ nativeHandle: 'codex-thread-1', title, workspaceId: 'wks-1' })

    const result = run(['--status', 'paused'], { CODEX_THREAD_ID: 'codex-thread-1' })

    expect(result.success, result.stderr).toBe(true)
    expect(result.stdout).toBe('🔴 old-task-name → 🟡 old-task-name\n')
    expect(paseoCalls()).toEqual([['agent', 'update', 'agent-1', '--name', '🟡 old-task-name']])
  },
)

test('refuses done while a file the session edited stays uncommitted', () => {
  const file = join(initRepo(), 'a.txt')
  writeFileSync(file, 'changed\n')
  const jsonl = writeClaudeSession('claude-dirty', editRecord(file))

  const result = run(['--status', 'done', 'uncommitted-gate-probe'], {
    CLAUDE_CODE_SESSION_ID: 'claude-dirty',
  })

  expect(result.success).toBe(false)
  expect(result.stderr).toContain('a.txt — edited (Edit)')
  expect(result.stderr).toContain('refusing done')
  expect(readFileSync(jsonl, 'utf8')).not.toContain('custom-title')
})

test('refuses done for a Bash side effect inside the call window', () => {
  const repo = initRepo()
  writeFileSync(join(repo, 'bun.lock'), 'side effect\n')
  writeClaudeSession('claude-bash', bashRecords(repo, 'bun add ai@7'))

  const result = run(['--status', 'done', 'uncommitted-gate-probe'], {
    CLAUDE_CODE_SESSION_ID: 'claude-bash',
  })

  expect(result.success).toBe(false)
  expect(result.stderr).toContain('bun.lock — bash `bun add ai@7`')
})

test('closes as done when the uncommitted file is explicitly left', () => {
  const file = join(initRepo(), 'a.txt')
  writeFileSync(file, 'changed\n')
  const jsonl = writeClaudeSession('claude-left', editRecord(file))

  const result = run(
    ['--status', 'done', '--leave', `${file}=local toggle`, 'uncommitted-gate-probe'],
    { CLAUDE_CODE_SESSION_ID: 'claude-left' },
  )

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe(
    `(unnamed) → 🟢 uncommitted-gate-probe\nleft uncommitted: ${file}=local toggle\n`,
  )
  expect(readFileSync(jsonl, 'utf8')).toContain('"customTitle":"🟢 uncommitted-gate-probe"')
})

test('rejects --leave outside --status done', () => {
  writeClaudeSession('claude-1', '{"type":"user"}\n')

  const result = run(
    ['--status', 'paused', '--leave', '/tmp/a.txt=reason', 'uncommitted-gate-probe'],
    { CLAUDE_CODE_SESSION_ID: 'claude-1' },
  )

  expect(result.success).toBe(false)
  expect(result.stderr).toContain('--leave only applies with --status done')
})

test('drops the emoji from the title and swaps the status label for the current workspace', () => {
  writePaseoStub()
  writeCliClientId()
  writePaseoAgent({ nativeHandle: 'codex-thread-1', workspaceId: 'wks-1' })
  writePaseoWorkspaces([
    { title: '🔴 multiprovider-session-naming', workspaceId: 'wks-1' },
  ])
  const result = runWorkspace(['--status', 'done'], {
    CODEX_THREAD_ID: 'codex-thread-1',
    ...fakeSocketEnv(['wks-1:active']),
  })

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe('multiprovider-session-naming [done]\n')
  expect(paseoCalls()).toEqual([
    ['workspace', 'rename', 'wks-1', 'multiprovider-session-naming'],
  ])
  expect(labelCalls()).toEqual([
    { assigned: true, color: 'emerald', name: 'done', workspaceId: 'wks-1' },
    { assigned: false, color: 'red', name: 'active', workspaceId: 'wks-1' },
  ])
})

test('titles an untitled workspace with an explicit feature and sets its status label', () => {
  writePaseoStub()
  writeCliClientId()
  writePaseoAgent({
    runtimeSessionId: 'claude-session-1',
    workspaceId: 'wks-1',
  })
  writePaseoWorkspaces([{ title: null, workspaceId: 'wks-1' }])
  const result = runWorkspace(
    ['--status=active', 'multiprovider-session-naming'],
    {
      CLAUDE_CODE_SESSION_ID: 'claude-session-1',
      ...fakeSocketEnv(),
    },
  )

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe('multiprovider-session-naming [active]\n')
  expect(paseoCalls()).toEqual([
    ['workspace', 'rename', 'wks-1', 'multiprovider-session-naming'],
  ])
  expect(labelCalls()).toEqual([
    { assigned: true, color: 'red', name: 'active', workspaceId: 'wks-1' },
  ])
})

test('keeps the title rename when the daemon is unreachable and skips the label', () => {
  writePaseoStub()
  writeCliClientId()
  writePaseoAgent({ nativeHandle: 'codex-thread-1', workspaceId: 'wks-1' })
  writePaseoWorkspaces([{ title: null, workspaceId: 'wks-1' }])

  const result = runWorkspace(
    ['--status', 'done', 'multiprovider-session-naming'],
    {
      CODEX_THREAD_ID: 'codex-thread-1',
      PASEO_LISTEN: '127.0.0.1:1',
    },
  )

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toContain('multiprovider-session-naming [done]')
  expect(result.stdout).toContain('status label skipped')
  expect(paseoCalls()).toEqual([
    ['workspace', 'rename', 'wks-1', 'multiprovider-session-naming'],
  ])
})

test('workspace rename fails without an exact current Paseo agent match', () => {
  writePaseoStub()
  writePaseoWorkspaces([{ title: null, workspaceId: 'wks-1' }])

  const result = runWorkspace(['multiprovider-session-naming'], {
    CODEX_THREAD_ID: 'codex-thread-1',
  })

  expect(result.success).toBe(false)
  expect(result.stderr).toContain(
    'no Paseo agent matches the current provider session',
  )
  expect(existsSync(calls)).toBe(false)
})

test('workspace rename rejects ambiguous Paseo agent matches', () => {
  writePaseoStub()
  writePaseoAgent({
    agentId: 'agent-1',
    nativeHandle: 'codex-thread-1',
    workspaceId: 'wks-1',
  })
  writePaseoAgent({
    agentId: 'agent-2',
    nativeHandle: 'codex-thread-1',
    workspaceId: 'wks-2',
  })
  writePaseoWorkspaces([
    { title: null, workspaceId: 'wks-1' },
    { title: null, workspaceId: 'wks-2' },
  ])

  const result = runWorkspace(['multiprovider-session-naming'], {
    CODEX_THREAD_ID: 'codex-thread-1',
  })

  expect(result.success).toBe(false)
  expect(result.stderr).toContain(
    'no Paseo agent matches the current provider session',
  )
  expect(existsSync(calls)).toBe(false)
})

test('workspace rename surfaces a Paseo CLI failure', () => {
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'codex-thread-1', workspaceId: 'wks-1' })
  writePaseoWorkspaces([{ title: null, workspaceId: 'wks-1' }])

  const result = runWorkspace(['multiprovider-session-naming'], {
    CODEX_THREAD_ID: 'codex-thread-1',
    TEST_FAIL_PASEO: '1',
  })

  expect(result.success).toBe(false)
  expect(result.stderr).toContain('Paseo workspace rename failed')
  expect(result.stdout).toBe('')
})

function run(
  args: string[],
  providerEnv: Record<string, string> = {},
): { stderr: string; stdout: string; success: boolean } {
  const env = isolatedEnv()

  const result = Bun.spawnSync(['bun', script, ...args], {
    cwd,
    env: {
      ...env,
      ...providerEnv,
    },
  })

  return {
    stderr: result.stderr.toString(),
    stdout: result.stdout.toString(),
    success: result.success,
  }
}

function runWorkspace(
  args: string[],
  providerEnv: Record<string, string>,
): { stderr: string; stdout: string; success: boolean } {
  const env = isolatedEnv()

  const command = providerEnv.PASEO_TEST_LABEL_CALLS
    ? ['bun', '--preload', fakeWebSocket, workspaceScript, ...args]
    : ['bun', workspaceScript, ...args]
  const result = Bun.spawnSync(command, {
    cwd,
    env: {
      ...env,
      ...providerEnv,
    },
  })

  return {
    stderr: result.stderr.toString(),
    stdout: result.stdout.toString(),
    success: result.success,
  }
}

function isolatedEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(PASEO_|CLAUDE_|CODEX_|AGENT_HARNESS|ANTHROPIC_|OP_|XDG_|SESSION_NAMING_)/.test(key)) continue
    env[key] = value
  }
  return {
    ...env,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    HOME: home,
    PASEO_HOME: join(home, '.paseo'),
    PASEO_LISTEN: `127.0.0.1:${40000 + Math.floor(Math.random() * 20000)}`,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    TEST_CALLS: calls,
  }
}

function initRepo(): string {
  const repo = join(cwd, 'repo')
  mkdirSync(repo)
  writeFileSync(join(repo, 'a.txt'), 'initial\n')
  const git = (...args: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', repo, ...args])
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'init')
  return repo
}

function editRecord(filePath: string): string {
  const content = [{ id: 'toolu_edit', input: { file_path: filePath }, name: 'Edit', type: 'tool_use' }]
  return `${JSON.stringify({ message: { content }, timestamp: new Date().toISOString(), type: 'assistant' })}\n`
}

function bashRecords(repo: string, command: string): string {
  const now = Date.now()
  const use = { id: 'toolu_bash', input: { command }, name: 'Bash', type: 'tool_use' }
  const result = { content: 'ok', tool_use_id: 'toolu_bash', type: 'tool_result' }
  return [
    { cwd: repo, message: { content: [use] }, timestamp: new Date(now - 5000).toISOString(), type: 'assistant' },
    { cwd: repo, message: { content: [result] }, timestamp: new Date(now + 5000).toISOString(), type: 'user' },
  ]
    .map((record) => `${JSON.stringify(record)}\n`)
    .join('')
}

function writeClaudeSession(sessionId: string, content: string): string {
  const projectDir = join(home, '.claude', 'projects', hashCwd(cwd))
  mkdirSync(projectDir, { recursive: true })
  const path = join(projectDir, `${sessionId}.jsonl`)
  writeFileSync(path, content)
  return path
}

function claudeTitles(path: string): string[] {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((record) => record.type === 'custom-title')
    .map((record) => record.customTitle)
}

function writeCodexStub(): void {
  writeExecutable(
    'codex',
    [
      '#!/usr/bin/env bun',
      "import { appendFileSync } from 'node:fs'",
      "import { createInterface } from 'node:readline'",
      'const lines = createInterface({ input: process.stdin })',
      'const input: string[] = []',
      'let initialized = false',
      "lines.on('line', line => {",
      '  const request = JSON.parse(line)',
      '  input.push(line)',
      '  if (request.id === 1) setTimeout(() => { initialized = true; process.stdout.write(\'{\\"id\\":1,\\"result\\":{}}\\n\') }, 5)',
      '  if (request.id === 2 && !initialized) process.stdout.write(\'{\\"id\\":2,\\"error\\":{\\"message\\":\\"initialize handshake incomplete\\"}}\\n\')',
      '  if (request.id === 2 && initialized) {',
      "    appendFileSync(process.env.TEST_CALLS!, JSON.stringify({ command: 'codex', args: process.argv.slice(2), input: input.join('\\n') + '\\n' }) + '\\n')",
      '    process.stdout.write(\'{\\"id\\":2,\\"result\\":{}}\\n\')',
      '  }',
      '})',
    ].join('\n'),
  )
}

function writePaseoStub(): void {
  writeExecutable(
    'paseo',
    [
      '#!/usr/bin/env bun',
      "import { appendFileSync } from 'node:fs'",
      "appendFileSync(process.env.TEST_CALLS!, JSON.stringify({ command: 'paseo', args: process.argv.slice(2) }) + '\\n')",
      "if (process.env.TEST_FAIL_PASEO === '1') process.exit(1)",
      "process.stdout.write('{}\\n')",
    ].join('\n'),
  )
}

function writePaseoAgent({
  agentId = 'agent-1',
  nativeHandle,
  runtimeSessionId,
  title,
  workspaceId,
}: {
  agentId?: string
  nativeHandle?: string
  runtimeSessionId?: string
  title?: string
  workspaceId: string
}): void {
  const agentDir = join(home, '.paseo', 'agents', 'project')
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    join(agentDir, `${agentId}.json`),
    JSON.stringify({
      id: agentId,
      persistence: nativeHandle === undefined ? {} : { nativeHandle },
      runtimeInfo:
        runtimeSessionId === undefined ? {} : { sessionId: runtimeSessionId },
      ...(title === undefined ? {} : { title }),
      workspaceId,
    }),
  )
}

function writePaseoWorkspaces(
  workspaces: Array<{ title: string | null; workspaceId: string }>,
): void {
  const projectsDir = join(home, '.paseo', 'projects')
  mkdirSync(projectsDir, { recursive: true })
  writeFileSync(
    join(projectsDir, 'workspaces.json'),
    JSON.stringify(workspaces),
  )
}

function writeExecutable(name: string, content: string): void {
  const path = join(bin, name)
  writeFileSync(path, content)
  chmodSync(path, 0o755)
}

function writeCliClientId(clientId = 'cid_test'): void {
  const paseoDir = join(home, '.paseo')
  mkdirSync(paseoDir, { recursive: true })
  writeFileSync(join(paseoDir, 'cli-client-id'), clientId)
}

function fakeSocketEnv(preassigned: string[] = []): Record<string, string> {
  return {
    PASEO_LISTEN: '127.0.0.1:1',
    PASEO_TEST_LABEL_CALLS: join(home, 'label-calls.jsonl'),
    PASEO_TEST_PREASSIGNED: preassigned.join(','),
  }
}

function labelCalls(): Array<{
  assigned: boolean
  color: string
  name: string
  workspaceId: string
}> {
  const recordFile = join(home, 'label-calls.jsonl')
  if (!existsSync(recordFile)) return []
  return readFileSync(recordFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function readCalls(): Array<{
  args: string[]
  command: string
  input?: string
}> {
  return readFileSync(calls, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

function paseoCalls(): string[][] {
  return readCalls()
    .filter((call) => call.command === 'paseo')
    .map((call) => call.args)
}

function hashCwd(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, '-')
}

function writeV2Workspaces(
  workspaces: Array<{ metadata?: Record<string, unknown>; title: string | null; workspaceId: string }>,
): void {
  const projectsDir = join(home, '.paseo', 'projects')
  mkdirSync(projectsDir, { recursive: true })
  writeFileSync(join(projectsDir, 'workspaces.v2.json'), JSON.stringify(workspaces))
}

test('--feature seeds a workspace that is blank in workspaces.v2.json despite a stale workspaces.json', () => {
  writeCodexStub()
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'codex-thread-1', workspaceId: 'wks-1' })
  writePaseoWorkspaces([{ title: 'stale-title', workspaceId: 'wks-1' }])
  writeV2Workspaces([{ title: null, workspaceId: 'wks-1' }])

  const result = run(['--feature', 'fresh-feature', 'test-task'], { CODEX_THREAD_ID: 'codex-thread-1' })

  expect(result.success, result.stderr).toBe(true)
  expect(paseoCalls()).toEqual([
    ['agent', 'update', 'agent-1', '--name', '🔴 test-task'],
    ['workspace', 'rename', 'wks-1', 'fresh-feature'],
  ])
})

test('--feature keeps a manual title from workspaces.v2.json', () => {
  writeCodexStub()
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'codex-thread-1', workspaceId: 'wks-1' })
  writePaseoWorkspaces([{ title: null, workspaceId: 'wks-1' }])
  writeV2Workspaces([{ title: 'manual-feature', workspaceId: 'wks-1' }])

  const result = run(['--feature', 'fresh-feature', 'test-task'], { CODEX_THREAD_ID: 'codex-thread-1' })

  expect(result.success, result.stderr).toBe(true)
  expect(paseoCalls()).toEqual([['agent', 'update', 'agent-1', '--name', '🔴 test-task']])
})

test.each([
  ['replaces the temporary title', 'fix the login redirect (auto-generated)', [['workspace', 'rename', 'wks-1', 'fresh-feature']]],
  ['keeps a title typed over the temporary one', 'Release planning', []],
])('--feature %s', (_contract, title, workspaceCalls) => {
  writeCodexStub()
  writePaseoStub()
  writePaseoAgent({ nativeHandle: 'codex-thread-1', workspaceId: 'wks-1' })
  writeV2Workspaces([
    { metadata: { 'agentHarness.temporaryTitle': 'fix the login redirect (auto-generated)' }, title, workspaceId: 'wks-1' },
  ])

  const result = run(['--feature', 'fresh-feature', 'test-task'], { CODEX_THREAD_ID: 'codex-thread-1' })

  expect(result.success, result.stderr).toBe(true)
  expect(paseoCalls()).toEqual([['agent', 'update', 'agent-1', '--name', '🔴 test-task'], ...workspaceCalls])
})

test('PASEO_AGENT_ID wins over another agent recorded with the same provider session', () => {
  writeCodexStub()
  writePaseoStub()
  writePaseoAgent({ agentId: 'agent-env', nativeHandle: 'codex-thread-1', workspaceId: 'wks-1' })
  writePaseoAgent({ agentId: 'agent-other', workspaceId: 'wks-2' })

  const result = run(['test-task'], { CODEX_THREAD_ID: 'codex-thread-1', PASEO_AGENT_ID: 'agent-env' })

  expect(result.success, result.stderr).toBe(true)
  expect(paseoCalls()).toEqual([['agent', 'update', 'agent-env', '--name', '🔴 test-task']])
})

test('PASEO_AGENT_ID of an agent bound to another session falls back to the provider session match', () => {
  writeCodexStub()
  writePaseoStub()
  writePaseoAgent({ agentId: 'agent-foreign', nativeHandle: 'codex-thread-9', workspaceId: 'wks-1' })
  writePaseoAgent({ agentId: 'agent-own', nativeHandle: 'codex-thread-1', workspaceId: 'wks-2' })

  const result = run(['test-task'], { CODEX_THREAD_ID: 'codex-thread-1', PASEO_AGENT_ID: 'agent-foreign' })

  expect(result.success, result.stderr).toBe(true)
  expect(paseoCalls()).toEqual([['agent', 'update', 'agent-own', '--name', '🔴 test-task']])
})

test('rename-workspace keeps the feature from workspaces.v2.json', () => {
  writePaseoStub()
  writeCliClientId()
  writePaseoAgent({ nativeHandle: 'codex-thread-1', workspaceId: 'wks-1' })
  writePaseoWorkspaces([{ title: 'stale-feature', workspaceId: 'wks-1' }])
  writeV2Workspaces([{ title: 'current-feature', workspaceId: 'wks-1' }])

  const result = runWorkspace(['--status', 'paused'], { CODEX_THREAD_ID: 'codex-thread-1', ...fakeSocketEnv() })

  expect(result.success, result.stderr).toBe(true)
  expect(result.stdout).toBe('current-feature [paused]\n')
  expect(paseoCalls()).toEqual([['workspace', 'rename', 'wks-1', 'current-feature']])
})
