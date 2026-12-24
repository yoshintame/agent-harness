import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const hook = resolve(import.meta.dir, '../shared/hooks/session-title.sh')
const enabled = process.env.SESSION_NAMING_E2E === '1'
const claudeBin = Bun.which('claude')
const codexBin = Bun.which('codex')
const syntheticKey = 'sk-synthetic-e2e'
const fileKey = 'sk-synthetic-file-key'

setDefaultTimeout(180_000)

let root: string
let home: string
let work: string
let bin: string
let calls: string
let requests: Array<{ apiKey?: string; format?: string; model?: string; path: string; prompt: string; stream?: boolean }>
let server: ReturnType<typeof Bun.serve>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'session-naming-e2e-'))
  home = join(root, 'home')
  work = join(root, 'work')
  bin = join(home, '.nix-profile', 'bin')
  calls = join(root, 'calls.jsonl')
  mkdirSync(bin, { recursive: true })
  mkdirSync(work, { recursive: true })
  mkdirSync(join(root, 'tmp'), { recursive: true })
  mkdirSync(join(root, 'secrets'), { recursive: true })
  writeFileSync(join(root, 'secrets', 'anthropic-api-key'), `${fileKey}\n`)
  requests = []
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handleRequest })
  writeTools()
})

afterEach(async () => {
  server.stop(true)
  await Bun.sleep(100)
  const claudeScratch = join('/tmp', `claude-${process.getuid?.() ?? 0}`, realpathSync(work).replace(/[^a-zA-Z0-9]/g, '-'))
  rmSync(claudeScratch, { force: true, recursive: true })
  rmSync(root, { force: true, recursive: true })
})

async function handleRequest(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname
  const body = (request.method === 'POST' ? await request.json().catch(() => ({})) : {}) as Record<string, any>
  requests.push({
    apiKey: request.headers.get('x-api-key') ?? undefined,
    format: body.output_config?.format?.type,
    model: body.model,
    path,
    prompt: JSON.stringify(body.messages ?? body.input ?? ''),
    stream: body.stream,
  })
  if (body.output_config?.format !== undefined) {
    const title = JSON.stringify(body.messages).includes('codex') ? 'codex-cold-start-probe' : 'claude-cold-start-probe'
    return Response.json({
      content: [{ type: 'text', text: JSON.stringify({ title }) }],
      role: 'assistant',
      stop_reason: 'end_turn',
      type: 'message',
    })
  }
  if (path.endsWith('/responses')) return sse(responsesEvents())
  if (body.stream === true) return sse(messageEvents(body.model))
  return Response.json({
    content: [{ type: 'text', text: 'ok' }],
    id: 'msg_plain',
    model: body.model,
    role: 'assistant',
    stop_reason: 'end_turn',
    stop_sequence: null,
    type: 'message',
    usage: { input_tokens: 1, output_tokens: 1 },
  })
}

function sse(events: Array<Record<string, unknown>>): Response {
  const text = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(text, { headers: { 'content-type': 'text/event-stream' } })
}

function messageEvents(model: string): Array<Record<string, unknown>> {
  return [
    {
      type: 'message_start',
      message: {
        content: [],
        id: 'msg_stream',
        model,
        role: 'assistant',
        stop_reason: null,
        stop_sequence: null,
        type: 'message',
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]
}

function responsesEvents(): Array<Record<string, unknown>> {
  const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 }
  return [
    { type: 'response.created', response: { id: 'resp_1' } },
    {
      type: 'response.output_item.done',
      item: { type: 'message', role: 'assistant', id: 'msg_1', content: [{ type: 'output_text', text: 'ok', annotations: [] }] },
    },
    { type: 'response.completed', response: { id: 'resp_1', usage } },
  ]
}

function writeTools(): void {
  for (const tool of ['bun', 'jq']) {
    const path = Bun.which(tool)
    if (!path) throw new Error(`${tool} not found on PATH`)
    symlinkSync(path, join(bin, tool))
  }
  if (codexBin) symlinkSync(codexBin, join(bin, 'codex'))
  const record = (command: string) =>
    `require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ command: ${JSON.stringify(command)}, args: process.argv.slice(2) }) + '\\n')`
  writeExecutable('op', ['#!/usr/bin/env bun', record('op'), 'process.exit(1)'])
  writeExecutable('claude', ['#!/usr/bin/env bun', record('claude'), 'process.exit(1)'])
  writeExecutable('osascript', ['#!/usr/bin/env bun', record('osascript')])
  writeExecutable('paseo', ['#!/usr/bin/env bun', record('paseo')])
}

function writeExecutable(name: string, lines: string[]): void {
  writeFileSync(join(bin, name), lines.join('\n'))
  chmodSync(join(bin, name), 0o755)
}

function baseEnv(): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    HOME: home,
    PASEO_HOME: join(home, '.paseo'),
    PASEO_LISTEN: `127.0.0.1:${40000 + Math.floor(Math.random() * 20000)}`,
    PATH: `${bin}:/usr/bin:/bin`,
    SESSION_NAMING_CONFIG: join(root, 'no-config.json'),
    SESSION_NAMING_API_KEY_FILE: join(root, 'secrets', 'anthropic-api-key'),
    SESSION_NAMING_STATE_DIR: join(root, 'state'),
    TMPDIR: join(root, 'tmp'),
  }
}

async function runCli(command: string[], env: Record<string, string>): Promise<{ exitCode: number; output: string }> {
  const child = Bun.spawn(command, { cwd: work, env, stdin: 'ignore', stderr: 'pipe', stdout: 'pipe' })
  const timer = setTimeout(() => child.kill(), 120_000)
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  clearTimeout(timer)
  return { exitCode, output: `${stdout}\n${stderr}` }
}

async function waitForResult(): Promise<Record<string, unknown>> {
  const state = join(root, 'state')
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const job = existsSync(state) ? readdirSync(state).find((entry) => existsSync(join(state, entry, 'result.json'))) : undefined
    if (job !== undefined) {
      await Bun.sleep(100)
      return JSON.parse(readFileSync(join(state, job, 'result.json'), 'utf8'))
    }
    await Bun.sleep(200)
  }
  throw new Error('no naming result')
}

function recordedCommands(): string[] {
  if (!existsSync(calls)) return []
  return readFileSync(calls, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line).command)
}

test.skipIf(!enabled || !claudeBin)('real Claude Code delivers the cold-start prompt to the hook and gets a background name', async () => {
  const settings = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: hook, timeout: 15 }] }] } }
  const run = await runCli(
    [claudeBin!, '-p', '--settings', JSON.stringify(settings), '--model', 'claude-sonnet-5-5', 'please fix the flaky upload retry'],
    {
      ...baseEnv(),
      ANTHROPIC_API_KEY: syntheticKey,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
    },
  )
  expect(run.exitCode, run.output).toBe(0)

  const result = await waitForResult()
  expect(result).toMatchObject({ status: 'named', name: '🔴 claude-cold-start-probe', source: 'api' })

  const projects = join(home, '.claude', 'projects')
  const transcripts = readdirSync(projects).flatMap((project) =>
    readdirSync(join(projects, project))
      .filter((file) => file.endsWith('.jsonl'))
      .map((file) => join(projects, project, file)),
  )
  expect(transcripts).toHaveLength(1)
  const titleRecords = readFileSync(transcripts[0]!, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((record) => record.type === 'custom-title')
  expect(titleRecords[0]).toEqual({ type: 'custom-title', sessionId: expect.any(String), customTitle: '🔴 claude-cold-start-probe' })
  expect([...new Set(titleRecords.map((record) => record.customTitle))]).toEqual(['🔴 claude-cold-start-probe'])

  const naming = requests.filter((request) => request.format === 'json_schema')
  expect(naming).toHaveLength(1)
  expect(naming[0]?.model).toBe('claude-haiku-5-5')
  expect(naming[0]?.apiKey).toBe(fileKey)
  expect(naming[0]?.prompt).toContain('please fix the flaky upload retry')
  expect(requests.some((request) => request.stream === true)).toBe(true)
  expect(requests.filter((request) => request.format !== 'json_schema').every((request) => request.apiKey !== fileKey)).toBe(true)
  expect(recordedCommands()).toEqual([])
  expectNoFileKey(join(root, 'state'))
})

test.skipIf(!enabled || !claudeBin)('real Claude Code without session persistence answers but starts no naming job', async () => {
  const settings = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: hook, timeout: 15 }] }] } }
  const run = await runCli(
    [claudeBin!, '-p', '--no-session-persistence', '--settings', JSON.stringify(settings), '--model', 'claude-sonnet-5-5', 'please fix the flaky upload retry'],
    {
      ...baseEnv(),
      ANTHROPIC_API_KEY: syntheticKey,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
    },
  )
  expect(run.exitCode, run.output).toBe(0)
  await Bun.sleep(3000)

  expect(requests.some((request) => request.stream === true)).toBe(true)
  expect(requests.filter((request) => request.format === 'json_schema')).toEqual([])
  expect(existsSync(join(root, 'state'))).toBe(false)
  const projects = join(home, '.claude', 'projects')
  const transcripts = existsSync(projects) ? readdirSync(projects, { recursive: true }).filter((file) => String(file).endsWith('.jsonl')) : []
  expect(transcripts).toEqual([])
  expect(recordedCommands()).toEqual([])
})

test.skipIf(!enabled || !codexBin)('real Codex delivers the cold-start prompt to the hook and gets a background name', async () => {
  const codexHome = join(home, '.codex')
  mkdirSync(codexHome, { recursive: true })
  writeFileSync(
    join(codexHome, 'config.toml'),
    [
      'model = "stub-model"',
      'model_provider = "stub"',
      '',
      '[model_providers.stub]',
      'name = "stub"',
      `base_url = "http://127.0.0.1:${server.port}/v1"`,
      'wire_api = "responses"',
      'env_key = "STUB_API_KEY"',
      '',
      '[[hooks.UserPromptSubmit]]',
      '[[hooks.UserPromptSubmit.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(hook)}`,
      'timeout = 15',
      '',
    ].join('\n'),
  )
  await trustUserHooks(codexHome)

  const run = await runCli(
    [codexBin!, 'exec', '--skip-git-repo-check', '-C', work, 'please fix the flaky codex upload retry'],
    { ...baseEnv(), STUB_API_KEY: syntheticKey },
  )
  expect(run.exitCode, run.output).toBe(0)

  const result = await waitForResult()
  expect(result).toMatchObject({ status: 'named', name: '🔴 codex-cold-start-probe', source: 'api' })
  const index = readFileSync(join(codexHome, 'session_index.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  expect(index.map((entry) => entry.thread_name)).toEqual(['🔴 codex-cold-start-probe'])

  const naming = requests.filter((request) => request.format === 'json_schema')
  expect(naming).toHaveLength(1)
  expect(naming[0]?.prompt).toContain('please fix the flaky codex upload retry')
  expect(naming[0]?.apiKey).toBe(fileKey)
  expect(recordedCommands()).toEqual([])
  expectNoFileKey(join(root, 'state'))
})

function expectNoFileKey(dir: string): void {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) expect(readFileSync(join(entry.parentPath, entry.name), 'utf8')).not.toContain(fileKey)
  }
}

async function trustUserHooks(codexHome: string): Promise<void> {
  const child = Bun.spawn([codexBin!, 'app-server', '--stdio'], {
    env: { CODEX_HOME: codexHome, HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    stderr: 'ignore',
    stdin: 'pipe',
    stdout: 'pipe',
  })
  const initialize = { id: 1, method: 'initialize', params: { capabilities: { experimentalApi: true }, clientInfo: { name: 'e2e', version: '0' } } }
  child.stdin.write(`${JSON.stringify(initialize)}\n`)
  child.stdin.write(`${JSON.stringify({ id: 2, method: 'hooks/list', params: { cwds: [work] } })}\n`)
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let line: string | undefined
  while (line === undefined) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value)
    line = buffer.split('\n').find((candidate) => candidate.includes('"id":2'))
  }
  child.kill()
  if (line === undefined) throw new Error('Codex hooks/list returned nothing')
  const hooks = JSON.parse(line).result.data[0].hooks.filter((entry: { source: string }) => entry.source === 'user')
  expect(hooks).toHaveLength(1)
  const state = hooks
    .map((entry: { currentHash: string; key: string }) => `\n[hooks.state.${JSON.stringify(entry.key)}]\ntrusted_hash = ${JSON.stringify(entry.currentHash)}\n`)
    .join('')
  writeFileSync(join(codexHome, 'config.toml'), readFileSync(join(codexHome, 'config.toml'), 'utf8') + state)
}
