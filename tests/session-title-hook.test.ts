import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const hook = join(import.meta.dir, '../shared/hooks/session-title.sh')
const namer = resolve(import.meta.dir, '../.apm/skills/rename-session/scripts/session-namer.ts')
const opReference = 'op://Synthetic/anthropic/credential'
const syntheticSecret = 'sk-synthetic-test-secret'

setDefaultTimeout(30_000)

type ApiMode = { kind: 'ok'; title: string } | { kind: 'error'; status: number }

let tmp: string
let home: string
let bin: string
let calls: string
let apiRequests: Array<{ body: Record<string, unknown>; headers: Record<string, string> }>
let apiMode: ApiMode
let server: ReturnType<typeof Bun.serve>

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'session-title-hook-test-'))
  home = join(tmp, 'home')
  bin = join(tmp, 'bin')
  calls = join(tmp, 'calls.jsonl')
  mkdirSync(home)
  mkdirSync(bin)
  for (const tool of ['jq', 'bun']) {
    const path = Bun.which(tool)
    if (!path) throw new Error(`${tool} not found on PATH`)
    symlinkSync(path, join(bin, tool))
  }
  writeStubs()
  apiRequests = []
  apiMode = { kind: 'ok', title: 'fix-login-redirect' }
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      apiRequests.push({
        body: (await request.json()) as Record<string, unknown>,
        headers: Object.fromEntries(request.headers.entries()),
      })
      if (apiMode.kind === 'error') {
        return Response.json({ type: 'error', error: { type: 'api_error', message: 'synthetic' } }, { status: apiMode.status })
      }
      return Response.json({
        content: [{ type: 'text', text: JSON.stringify({ title: apiMode.title }) }],
        role: 'assistant',
        stop_reason: 'end_turn',
        type: 'message',
      })
    },
  })
})

afterEach(async () => {
  server.stop(true)
  await Bun.sleep(50)
  rmSync(tmp, { force: true, recursive: true })
})

function env(extra: Record<string, string> = {}): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    HOME: home,
    PASEO_HOME: join(home, '.paseo'),
    PASEO_LISTEN: `127.0.0.1:${40000 + Math.floor(Math.random() * 20000)}`,
    PATH: `${bin}:/usr/bin:/bin`,
    SESSION_NAMING_OP_REF: opReference,
    SESSION_NAMING_TRANSCRIPT_WAIT_MS: '3000',
    TEST_CALLS: calls,
    TEST_OP_SECRET: syntheticSecret,
    ...extra,
  }
}

function runHook(input: Record<string, unknown>, extra: Record<string, string> = {}): string {
  const result = Bun.spawnSync(['bash', hook], {
    env: env(extra),
    stdin: Buffer.from(JSON.stringify(input)),
  })
  expect(result.exitCode).toBe(0)
  return result.stdout.toString()
}

function prepare(input: Record<string, unknown>, extra: Record<string, string> = {}): string {
  const result = Bun.spawnSync(['bun', namer, 'prepare'], { env: env(extra), stdin: Buffer.from(JSON.stringify(input)) })
  expect(result.exitCode).toBe(0)
  return result.stdout.toString().trim()
}

async function runJob(job: string, extra: Record<string, string> = {}): Promise<void> {
  const child = Bun.spawn(['bun', namer, 'run', job], { env: env(extra), stderr: 'pipe', stdout: 'pipe' })
  await child.exited
}

function jobDir(provider: string, sessionId: string): string {
  return join(home, '.local', 'state', 'agent-harness', 'session-naming', `${provider}-${sessionId}`)
}

async function waitForResult(provider: string, sessionId: string): Promise<Record<string, unknown>> {
  const path = join(jobDir(provider, sessionId), 'result.json')
  const deadline = Date.now() + 20_000
  while (!existsSync(path)) {
    if (Date.now() > deadline) {
      const log = join(jobDir(provider, sessionId), 'log')
      throw new Error(`no result for ${provider}-${sessionId}: ${existsSync(log) ? readFileSync(log, 'utf8') : 'no log'}`)
    }
    await Bun.sleep(50)
  }
  await Bun.sleep(50)
  return JSON.parse(readFileSync(path, 'utf8'))
}

function transcriptPath(): string {
  return join(home, '.claude', 'projects', '-work-repo', 'sess-1.jsonl')
}

function claudeInput(prompt = 'почини редирект после логина'): Record<string, unknown> {
  return { session_id: 'sess-1', cwd: '/work/repo', transcript_path: transcriptPath(), prompt }
}

function codexInput(prompt = 'fix the flaky login test'): Record<string, unknown> {
  return { session_id: 'thread-1', turn_id: 'turn-1', cwd: '/work/repo', prompt }
}

function writeTranscript(records: Record<string, unknown>[]): void {
  mkdirSync(join(home, '.claude', 'projects', '-work-repo'), { recursive: true })
  writeFileSync(transcriptPath(), records.map((record) => `${JSON.stringify(record)}\n`).join(''))
}

function claudeTitles(): string[] {
  if (!existsSync(transcriptPath())) return []
  return readFileSync(transcriptPath(), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((record) => record.type === 'custom-title')
    .map((record) => record.customTitle)
}

function writePaseo(
  agentTitle: string | null = null,
  workspaceTitle: string | null = null,
  labels: Record<string, string> = {},
): void {
  writePaseoAgentTitle(agentTitle, labels)
  writePaseoWorkspaceTitle(workspaceTitle)
}

function writePaseoAgentTitle(title: string | null, labels: Record<string, string> = {}): void {
  const agents = join(home, '.paseo', 'agents', 'project')
  mkdirSync(agents, { recursive: true })
  writeFileSync(
    join(agents, 'agent-1.json'),
    JSON.stringify({ id: 'agent-1', labels, persistence: {}, runtimeInfo: {}, title, workspaceId: 'wks_example' }),
  )
}

function writePaseoWorkspaceTitle(title: string | null): void {
  mkdirSync(join(home, '.paseo', 'projects'), { recursive: true })
  writeFileSync(
    join(home, '.paseo', 'projects', 'workspaces.json'),
    JSON.stringify([{ title, workspaceId: 'wks_example' }]),
  )
}

const paseoEnv = { PASEO_AGENT_ID: 'agent-1', PASEO_WORKSPACE_ID: 'wks_example' }

function readCalls(): Array<Record<string, unknown> & { command: string }> {
  if (!existsSync(calls)) return []
  return readFileSync(calls, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function callsOf(command: string): Array<Record<string, unknown>> {
  return readCalls().filter((call) => call.command === command)
}

function paseoArgs(): unknown[] {
  return callsOf('paseo').map((call) => call.args)
}

function writeHandoff(name: string, frontmatter: string[]): string {
  const path = join(tmp, name)
  writeFileSync(path, ['---', 'status: open', 'created_by: claude:creator', ...frontmatter, '---', '', '# Task', ''].join('\n'))
  return path
}

function writeExecutable(name: string, lines: string[]): void {
  const path = join(bin, name)
  writeFileSync(path, lines.join('\n'))
  chmodSync(path, 0o755)
}

function writeStubs(): void {
  const record = (fields: string) =>
    `appendFileSync(process.env.TEST_CALLS!, JSON.stringify({ ${fields} }) + '\\n')`
  writeExecutable('paseo', [
    '#!/usr/bin/env bun',
    "import { appendFileSync } from 'node:fs'",
    record("command: 'paseo', args: process.argv.slice(2), paseoHome: process.env.PASEO_HOME"),
  ])
  writeExecutable('osascript', [
    '#!/usr/bin/env bun',
    "import { appendFileSync } from 'node:fs'",
    record("command: 'osascript', args: process.argv.slice(2)"),
  ])
  writeExecutable('op', [
    '#!/usr/bin/env bun',
    "import { appendFileSync } from 'node:fs'",
    record("command: 'op', args: process.argv.slice(2), keyReference: process.env.ANTHROPIC_API_KEY"),
    "const separator = process.argv.indexOf('--')",
    'const env = { ...process.env }',
    "if (env.ANTHROPIC_API_KEY?.startsWith('op://')) env.ANTHROPIC_API_KEY = process.env.TEST_OP_SECRET",
    "const child = Bun.spawnSync(process.argv.slice(separator + 1), { env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })",
    'process.exit(child.exitCode ?? 1)',
  ])
  writeExecutable('claude', [
    '#!/usr/bin/env bun',
    "import { appendFileSync } from 'node:fs'",
    'const input = await Bun.stdin.text()',
    record("command: 'claude', args: process.argv.slice(2), child: process.env.AGENT_HARNESS_CHILD, cwd: process.cwd(), input"),
    "if (process.env.TEST_CLAUDE_FAIL === '1') process.exit(1)",
    "process.stdout.write('fallback-named-task\\n')",
  ])
  writeExecutable('codex', [
    '#!/usr/bin/env bun',
    "import { appendFileSync, mkdirSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "import { createInterface } from 'node:readline'",
    'const lines = createInterface({ input: process.stdin })',
    "lines.on('line', (line) => {",
    '  const request = JSON.parse(line)',
    "  if (request.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n')",
    '  if (request.id === 2) {',
    `    ${record("command: 'codex', params: request.params")}`,
    '    mkdirSync(process.env.CODEX_HOME!, { recursive: true })',
    "    appendFileSync(join(process.env.CODEX_HOME!, 'session_index.jsonl'), JSON.stringify({ id: request.params.threadId, thread_name: request.params.name }) + '\\n')",
    "    process.stdout.write(JSON.stringify({ id: 2, result: {} }) + '\\n')",
    '  }',
    '})',
  ])
}

test('a cold Claude start gets no instruction and is named in the background through one API call', async () => {
  writeTranscript([{ type: 'user', message: { content: 'почини редирект после логина' } }])
  writePaseo()

  expect(runHook(claudeInput(), paseoEnv)).toBe('')
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'named', name: '🔴 fix-login-redirect', source: 'api' })
  expect(claudeTitles()).toEqual(['🔴 fix-login-redirect'])
  expect(apiRequests).toHaveLength(1)
  const [request] = apiRequests
  expect(request?.headers['x-api-key']).toBe(syntheticSecret)
  expect(request?.body.model).toBe('claude-haiku-5-5')
  expect(request?.body.output_config).toMatchObject({ format: { type: 'json_schema' } })
  expect(JSON.stringify(request?.body.messages)).toContain('почини редирект после логина')
  expect(callsOf('op')).toEqual([
    expect.objectContaining({ args: ['run', '--', expect.any(String), namer, 'api'], keyReference: opReference }),
  ])
  expect(paseoArgs()).toEqual([
    ['agent', 'update', 'agent-1', '--name', '🔴 fix-login-redirect'],
    ['workspace', 'rename', 'wks_example', 'fix-login-redirect'],
  ])
  expect(callsOf('paseo').every((call) => call.paseoHome === join(home, '.paseo'))).toBe(true)
  expect(callsOf('claude')).toEqual([])
  expect(callsOf('osascript')).toEqual([])
  expect(existsSync(join(jobDir('claude', 'sess-1'), 'job.json'))).toBe(false)
})

test('a cold Codex start is named through the App Server and keeps a titled workspace', async () => {
  apiMode = { kind: 'ok', title: 'stabilize-login-test' }
  writePaseo(null, 'existing-task')

  expect(runHook(codexInput(), paseoEnv)).toBe('')
  const result = await waitForResult('codex', 'thread-1')

  expect(result).toMatchObject({ status: 'named', name: '🔴 stabilize-login-test', workspace: 'kept-manual' })
  expect(callsOf('codex')).toEqual([
    expect.objectContaining({ params: { name: '🔴 stabilize-login-test', threadId: 'thread-1' } }),
  ])
  expect(paseoArgs()).toEqual([['agent', 'update', 'agent-1', '--name', '🔴 stabilize-login-test']])
})

test('a Claude handoff pickup takes the contract fields without a model and leaves the handoff untouched', async () => {
  const handoff = writeHandoff('any-file-name.md', [
    'workspace_id: "wks_previous"',
    'successor_name: "🔴 test-task #2"',
    'workspace_title: "test-task"',
  ])
  const before = readFileSync(handoff, 'utf8')
  writeTranscript([])
  writePaseo()

  expect(runHook(claudeInput(`/handoff-pickup ${handoff}`), paseoEnv)).toBe('')
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'named', name: '🔴 test-task #2', source: 'handoff' })
  expect(claudeTitles()).toEqual(['🔴 test-task #2'])
  expect(paseoArgs()).toEqual([
    ['agent', 'update', 'agent-1', '--name', '🔴 test-task #2'],
    ['workspace', 'rename', 'wks_example', 'test-task'],
  ])
  expect(apiRequests).toEqual([])
  expect(callsOf('op')).toEqual([])
  expect(callsOf('claude')).toEqual([])
  expect(readFileSync(handoff, 'utf8')).toBe(before)
})

test('a pickup inside the handoff workspace names its still empty workspace', async () => {
  const handoff = writeHandoff('same-workspace.md', [
    'workspace_id: "wks_example"',
    'successor_name: "🔴 test-task #3"',
    'workspace_title: "test-task"',
  ])
  writeTranscript([])
  writePaseo()

  runHook(claudeInput(`/handoff-pickup ${handoff}`), paseoEnv)
  await waitForResult('claude', 'sess-1')

  expect(paseoArgs()).toEqual([
    ['agent', 'update', 'agent-1', '--name', '🔴 test-task #3'],
    ['workspace', 'rename', 'wks_example', 'test-task'],
  ])
})

test('a pickup in Paseo replaces the agent and workspace titles Paseo derived from the pickup prompt', async () => {
  const handoff = writeHandoff('derived-titles.md', ['successor_name: "🔴 test-task #2"', 'workspace_title: "test-task"'])
  const prompt = `/handoff-pickup ${handoff}`
  const derived = prompt.slice(0, 60).trim()
  writeTranscript([])
  writePaseo(derived, derived)

  runHook(claudeInput(prompt), paseoEnv)
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ agent: 'renamed', workspace: 'renamed' })
  expect(paseoArgs()).toEqual([
    ['agent', 'update', 'agent-1', '--name', '🔴 test-task #2'],
    ['workspace', 'rename', 'wks_example', 'test-task'],
  ])
  expect(apiRequests).toEqual([])
})

test('a pickup keeps a manual workspace title', async () => {
  const handoff = writeHandoff('manual-workspace.md', ['successor_name: "🔴 test-task #2"', 'workspace_title: "test-task"'])
  writeTranscript([])
  writePaseo(null, 'Release planning')

  runHook(claudeInput(`/handoff-pickup ${handoff}`), paseoEnv)
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ workspace: 'kept-manual' })
  expect(paseoArgs()).toEqual([['agent', 'update', 'agent-1', '--name', '🔴 test-task #2']])
})

test('a pickup of a missing handoff file still uses no model', async () => {
  writeTranscript([])

  runHook(claudeInput(`/handoff-pickup ${join(tmp, 'gone-away-handoff.md')}`))
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'named', name: '🔴 gone-away-handoff', source: 'handoff' })
  expect(apiRequests).toEqual([])
  expect(callsOf('op')).toEqual([])
  expect(callsOf('claude')).toEqual([])
})

test('the prompt-derived Paseo titles are replaced on a cold start', async () => {
  writeTranscript([])
  writePaseo('почини редирект после логина', 'почини редирект после логина')

  runHook(claudeInput(), paseoEnv)
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ agent: 'renamed', workspace: 'renamed' })
  expect(paseoArgs()).toEqual([
    ['agent', 'update', 'agent-1', '--name', '🔴 fix-login-redirect'],
    ['workspace', 'rename', 'wks_example', 'fix-login-redirect'],
  ])
})

test('a manual Paseo agent name without a status emoji set while the model answers is kept', async () => {
  writeTranscript([])
  writePaseo('почини редирект после логина', null)
  const job = prepare(claudeInput(), paseoEnv)
  writePaseoAgentTitle('Login bug follow-up')
  writePaseoWorkspaceTitle('Auth cleanup')

  await runJob(job, paseoEnv)

  expect(JSON.parse(readFileSync(join(job, 'result.json'), 'utf8'))).toMatchObject({
    status: 'named',
    agent: 'kept-manual',
    workspace: 'kept-manual',
  })
  expect(claudeTitles()).toEqual(['🔴 fix-login-redirect'])
  expect(paseoArgs()).toEqual([])
})

test('a manual Paseo agent name present before the prompt is kept', async () => {
  writeTranscript([])
  writePaseo('Login bug follow-up', 'Auth cleanup')

  runHook(claudeInput(), paseoEnv)
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'named', source: 'api', agent: 'kept-manual', workspace: 'kept-manual' })
  expect(paseoArgs()).toEqual([])
})

test('a model title equal to the first prompt line is made distinct', async () => {
  apiMode = { kind: 'ok', title: 'fix-login-redirect' }
  writeTranscript([])
  writePaseo('fix-login-redirect', 'fix-login-redirect')

  runHook(claudeInput('fix-login-redirect\nthe callback loses the return url'), paseoEnv)
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'named', name: '🔴 fix-login-redirect-task' })
  expect(paseoArgs()).toEqual([
    ['agent', 'update', 'agent-1', '--name', '🔴 fix-login-redirect-task'],
    ['workspace', 'rename', 'wks_example', 'fix-login-redirect-task'],
  ])
})

test('a harness child prepares no job even when the namer is called directly', () => {
  writeTranscript([])

  expect(prepare(claudeInput(), { AGENT_HARNESS_CHILD: '1' })).toBe('')
  expect(existsSync(join(home, '.local', 'state', 'agent-harness'))).toBe(false)
})

test('a Paseo child agent gets no job and no model call', () => {
  writeTranscript([])
  writePaseo(null, null, { 'paseo.parent-agent-id': 'parent-agent' })

  expect(runHook(claudeInput(), paseoEnv)).toBe('')
  expect(prepare(claudeInput(), paseoEnv)).toBe('')
  expect(existsSync(jobDir('claude', 'sess-1'))).toBe(false)
  expect(apiRequests).toEqual([])
})

test('a legacy Codex pickup is named from the handoff filename without a model', async () => {
  const handoff = writeHandoff('2026-12-20-sample-feature-rollout-plan.md', [])
  writePaseo()

  runHook(codexInput(`$handoff-pickup ${handoff}`), paseoEnv)
  const result = await waitForResult('codex', 'thread-1')

  expect(result).toMatchObject({ status: 'named', name: '🔴 sample-feature-rollout-plan', source: 'handoff' })
  expect(paseoArgs()).toEqual([
    ['agent', 'update', 'agent-1', '--name', '🔴 sample-feature-rollout-plan'],
    ['workspace', 'rename', 'wks_example', 'sample-feature-rollout-plan'],
  ])
  expect(apiRequests).toEqual([])
  expect(callsOf('claude')).toEqual([])
})

test('an API failure falls back to claude -p as a harness child and posts a notification', async () => {
  apiMode = { kind: 'error', status: 500 }
  writeTranscript([])

  runHook(claudeInput())
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'named', name: '🔴 fallback-named-task', source: 'fallback' })
  expect(claudeTitles()).toEqual(['🔴 fallback-named-task'])
  const [fallback] = callsOf('claude')
  expect(fallback?.child).toBe('1')
  expect(fallback?.args).toEqual(expect.arrayContaining(['-p', '--model', 'haiku', '--no-session-persistence']))
  expect(String(fallback?.input)).toContain('почини редирект после логина')
  const notifications = callsOf('osascript')
  expect(notifications).toHaveLength(1)
  expect(JSON.stringify(notifications[0]?.args)).toContain('Anthropic API returned 500')
})

test('without an op reference the namer skips the API and uses the fallback', async () => {
  writeTranscript([])

  runHook(claudeInput(), { SESSION_NAMING_OP_REF: '' })
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'named', source: 'fallback' })
  expect(callsOf('op')).toEqual([])
  expect(apiRequests).toEqual([])
  expect(JSON.stringify(callsOf('osascript')[0]?.args)).toContain('no 1Password reference')
})

test('when the API and the fallback both fail nothing is renamed and a notification says so', async () => {
  apiMode = { kind: 'error', status: 529 }
  writeTranscript([])
  writePaseo()

  runHook(claudeInput(), { ...paseoEnv, TEST_CLAUDE_FAIL: '1' })
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'failed' })
  expect(claudeTitles()).toEqual([])
  expect(paseoArgs()).toEqual([])
  expect(JSON.stringify(callsOf('osascript')[0]?.args)).toContain('Session naming failed')
})

test('a repeat prompt in a named session starts no job', () => {
  writeTranscript([{ type: 'custom-title', customTitle: '🔴 fix-login-redirect' }, { type: 'assistant' }])

  expect(runHook(claudeInput('ещё одно'))).toBe('')
  expect(existsSync(jobDir('claude', 'sess-1'))).toBe(false)
})

test('a resumed unnamed session starts no job', () => {
  writeTranscript([{ type: 'user', message: { content: 'old prompt' } }, { type: 'assistant' }])

  expect(prepare(claudeInput())).toBe('')
  expect(existsSync(jobDir('claude', 'sess-1'))).toBe(false)
})

test('a resumed unnamed Codex thread starts no job', () => {
  const rollout = join(tmp, 'rollout.jsonl')
  writeFileSync(rollout, `${JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant' } })}\n`)

  expect(prepare({ ...codexInput(), transcript_path: rollout })).toBe('')
})

test('a duplicate first-prompt hook prepares only one job', () => {
  writeTranscript([])

  expect(prepare(claudeInput())).toBe(jobDir('claude', 'sess-1'))
  expect(prepare(claudeInput())).toBe('')
})

test('a harness child session gets neither an instruction nor a job', () => {
  writeTranscript([])

  expect(runHook(claudeInput(), { AGENT_HARNESS_CHILD: '1' })).toBe('')
  expect(runHook(codexInput(), { AGENT_HARNESS_CHILD: '1' })).toBe('')
  expect(existsSync(join(home, '.local', 'state', 'agent-harness'))).toBe(false)
})

test('a manual rename before the reply arrives wins', async () => {
  writeTranscript([])
  writePaseo()
  const job = prepare(claudeInput(), paseoEnv)
  writeTranscript([{ type: 'custom-title', customTitle: 'my manual title' }])

  await runJob(job, paseoEnv)

  expect(JSON.parse(readFileSync(join(job, 'result.json'), 'utf8'))).toMatchObject({
    status: 'skipped',
    reason: 'session was named meanwhile',
  })
  expect(claudeTitles()).toEqual(['my manual title'])
  expect(paseoArgs()).toEqual([])
})

test('a late reply past the job lifetime is dropped', async () => {
  writeTranscript([])
  const job = prepare(claudeInput())
  const path = join(job, 'job.json')
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), createdAt: Date.now() - 60 * 60_000 }))

  await runJob(job)

  expect(JSON.parse(readFileSync(join(job, 'result.json'), 'utf8'))).toMatchObject({ status: 'skipped', reason: 'stale job' })
  expect(apiRequests).toEqual([])
  expect(claudeTitles()).toEqual([])
})

test('a Paseo agent that already holds a status name keeps it and lends it to the session', async () => {
  writeTranscript([])
  writePaseo('🔴 planned-task-name')

  runHook(claudeInput(), paseoEnv)
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'named', name: '🔴 planned-task-name', source: 'paseo-agent', agent: 'unchanged' })
  expect(apiRequests).toEqual([])
  expect(paseoArgs()).toEqual([['workspace', 'rename', 'wks_example', 'planned-task-name']])
})

test('a paused session is reactivated on the next prompt and keeps its continuation number', () => {
  writeTranscript([{ type: 'custom-title', customTitle: '🟡 test-task #2' }, { type: 'assistant' }])

  runHook(claudeInput('продолжаем'))

  expect(claudeTitles()).toEqual(['🟡 test-task #2', '🔴 test-task #2'])
})

test('a done legacy-named session is reactivated without losing its old name', () => {
  writeTranscript([{ type: 'custom-title', customTitle: '🟢 impl/old-style-name' }, { type: 'assistant' }])

  runHook(claudeInput('ещё правка'))

  expect(claudeTitles()).toEqual(['🟢 impl/old-style-name', '🔴 impl/old-style-name'])
})

function writeV2Workspaces(records: Array<Record<string, unknown>>): void {
  mkdirSync(join(home, '.paseo', 'projects'), { recursive: true })
  writeFileSync(join(home, '.paseo', 'projects', 'workspaces.v2.json'), JSON.stringify(records))
}

test('workspaces.v2.json is authoritative over a stale workspaces.json', async () => {
  writeTranscript([])
  writePaseo(null, 'Stale manual title')
  writeV2Workspaces([{ title: null, workspaceId: 'wks_example' }])

  runHook(claudeInput(), paseoEnv)
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'named', workspace: 'renamed' })
  expect(paseoArgs()).toContainEqual(['workspace', 'rename', 'wks_example', 'fix-login-redirect'])
})

test('a manual title in workspaces.v2.json is kept even when workspaces.json is blank', async () => {
  writeTranscript([])
  writePaseo(null, null)
  writeV2Workspaces([{ title: 'Release planning', workspaceId: 'wks_example' }])

  runHook(claudeInput(), paseoEnv)
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'named', workspace: 'kept-manual' })
  expect((paseoArgs() as string[][]).filter((args) => args[0] === 'workspace')).toEqual([])
})

test('an archived workspace in workspaces.v2.json is never renamed', async () => {
  writeTranscript([])
  writePaseo(null, null)
  writeV2Workspaces([{ archivedAt: '2026-12-01T00:00:00.000Z', title: null, workspaceId: 'wks_example' }])

  runHook(claudeInput(), paseoEnv)
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'named', workspace: 'workspace not found' })
  expect((paseoArgs() as string[][]).filter((args) => args[0] === 'workspace')).toEqual([])
})

test('a handoff another session already picked up is not named without force', () => {
  const handoff = writeHandoff('taken-elsewhere.md', [
    'successor_name: "🔴 test-task #2"',
    'consumed_by: [claude:other-session]',
    'consumed_at: [2026-12-01T00:00:00.000Z]',
  ])
  writeTranscript([])

  expect(prepare(claudeInput(`/handoff-pickup ${handoff}`))).toBe('')
  expect(existsSync(jobDir('claude', 'sess-1'))).toBe(false)
  expect(apiRequests).toEqual([])
})

test('a forced pickup of a taken handoff is named from it without a model', async () => {
  const handoff = writeHandoff('taken-forced.md', ['successor_name: "🔴 test-task #2"', 'consumed_by: [other-session]'])
  writeTranscript([])

  runHook(claudeInput(`/handoff-pickup ${handoff} force`))
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'named', name: '🔴 test-task #2', source: 'handoff' })
  expect(apiRequests).toEqual([])
})

test('a missing paseo binary still finishes the job and removes the prompt', async () => {
  rmSync(join(bin, 'paseo'))
  writeTranscript([])
  writePaseo()

  runHook(claudeInput(), paseoEnv)
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'named', agent: 'failed', workspace: 'failed' })
  expect(claudeTitles()).toEqual(['🔴 fix-login-redirect'])
  expect(existsSync(join(jobDir('claude', 'sess-1'), 'job.json'))).toBe(false)
})

test('planName keeps its three-argument form for callers without a session', async () => {
  const { planName } = await import('../.apm/skills/rename-session/scripts/session-namer')
  const open = writeHandoff('open-three-args.md', ['successor_name: "🔴 test-task #2"', 'workspace_title: "test-task"'])
  const taken = writeHandoff('taken-three-args.md', ['successor_name: "🔴 test-task #2"', 'consumed_by: [claude:someone]'])

  expect(planName(`/handoff-pickup ${open}`, undefined, undefined)).toEqual({ kind: 'handoff', name: '🔴 test-task #2', workspaceTitle: 'test-task' })
  expect(planName(`/handoff-pickup ${taken}`, undefined, undefined)).toBeUndefined()
})

function sideEffectCalls(): string[] {
  return readCalls()
    .map((call) => call.command)
    .filter((command) => ['op', 'claude', 'osascript', 'paseo', 'codex'].includes(command))
}

test('an internal Paseo agent with PASEO_AGENT_ID, no workspace and no record starts no job', () => {
  writeTranscript([])
  const internalEnv = { PASEO_AGENT_ID: 'internal-agent' }

  expect(runHook(claudeInput(), internalEnv)).toBe('')
  expect(runHook(codexInput('Write a concise git commit message for the changes below.'), internalEnv)).toBe('')
  expect(prepare(codexInput(), internalEnv)).toBe('')

  expect(existsSync(join(home, '.local', 'state', 'agent-harness'))).toBe(false)
  expect(apiRequests).toEqual([])
  expect(sideEffectCalls()).toEqual([])
})

test('a missing agent record that never appears skips the job before any model call', async () => {
  writeTranscript([])
  writePaseoWorkspaceTitle(null)

  runHook(claudeInput(), { ...paseoEnv, SESSION_NAMING_AGENT_WAIT_MS: '600' })
  const result = await waitForResult('claude', 'sess-1')

  expect(result).toMatchObject({ status: 'skipped', reason: 'paseo agent record missing' })
  expect(claudeTitles()).toEqual([])
  expect(apiRequests).toEqual([])
  expect(sideEffectCalls()).toEqual([])
})

test('a delayed agent record is waited for and then named normally', async () => {
  writeTranscript([])
  const job = prepare(claudeInput(), paseoEnv)
  expect(job).toBe(jobDir('claude', 'sess-1'))

  const running = runJob(job, { ...paseoEnv, SESSION_NAMING_AGENT_WAIT_MS: '5000' })
  await Bun.sleep(700)
  writePaseo()
  await running

  expect(JSON.parse(readFileSync(join(job, 'result.json'), 'utf8'))).toMatchObject({ status: 'named', name: '🔴 fix-login-redirect', agent: 'renamed' })
  expect(apiRequests).toHaveLength(1)
})

test('a delayed agent record that turns out to be a child is never named', async () => {
  writeTranscript([])
  const job = prepare(claudeInput(), paseoEnv)

  const running = runJob(job, { ...paseoEnv, SESSION_NAMING_AGENT_WAIT_MS: '5000' })
  await Bun.sleep(700)
  writePaseo(null, null, { 'paseo.parent-agent-id': 'parent-agent' })
  await running

  expect(JSON.parse(readFileSync(join(job, 'result.json'), 'utf8'))).toMatchObject({ status: 'skipped', reason: 'paseo child agent' })
  expect(claudeTitles()).toEqual([])
  expect(apiRequests).toEqual([])
  expect(sideEffectCalls()).toEqual([])
})

function writeForeignAgent(nativeHandle: string): void {
  const agents = join(home, '.paseo', 'agents', 'project')
  mkdirSync(agents, { recursive: true })
  writeFileSync(
    join(agents, 'agent-1.json'),
    JSON.stringify({ id: 'agent-1', labels: {}, persistence: { nativeHandle }, runtimeInfo: {}, title: '', workspaceId: 'wks_example' }),
  )
}

test('a delayed agent record of another provider session is skipped before any model call', async () => {
  writeTranscript([])
  writePaseoWorkspaceTitle(null)
  const job = prepare(claudeInput(), paseoEnv)

  const running = runJob(job, { ...paseoEnv, SESSION_NAMING_AGENT_WAIT_MS: '5000' })
  await Bun.sleep(700)
  writeForeignAgent('other-session')
  await running

  expect(JSON.parse(readFileSync(join(job, 'result.json'), 'utf8'))).toMatchObject({ status: 'skipped', reason: 'agent belongs to another session' })
  expect(claudeTitles()).toEqual([])
  expect(apiRequests).toEqual([])
  expect(sideEffectCalls()).toEqual([])
})

test('an agent record that gains another session before the write is left alone with its workspace', async () => {
  writeTranscript([])
  writePaseo()
  const job = prepare(claudeInput(), paseoEnv)
  writeForeignAgent('other-session')

  await runJob(job, paseoEnv)

  expect(JSON.parse(readFileSync(join(job, 'result.json'), 'utf8'))).toMatchObject({
    status: 'named',
    agent: 'agent belongs to another session',
    workspace: 'skipped',
  })
  expect(paseoArgs()).toEqual([])
})
