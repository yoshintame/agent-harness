import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { DaemonClient } from '@getpaseo/client/internal/daemon-client'

import { localCredentialOf } from '../paseo/plugins/session-opener/server/daemon-import'

const E2E = process.env.SESSION_NAMING_PASEO_E2E === '1'
const hook = resolve(import.meta.dir, '../shared/hooks/session-title.sh')
const plugin = resolve(import.meta.dir, '../paseo/plugins/session-opener')
const TITLE_KEY = 'agentHarness.temporaryTitle'
const DENY = /^(PASEO_|CLAUDE|CODEX_|OPENAI_|ANTHROPIC_|AGENT_HARNESS|SESSION_NAMING_|XDG_|OP_|HTTPS?_PROXY$|ALL_PROXY$|NO_PROXY$|https?_proxy$|all_proxy$|no_proxy$)/

let root = ''
let env: Record<string, string> = {}
let daemon: ChildProcess | null = null
let mock: ReturnType<typeof Bun.serve> | null = null
let proxy: net.Server | null = null
const namingPrompts: string[] = []
const namingKeys: Array<string | null> = []
const fileKey = 'sk-synthetic-file-key'
const proxyHits: string[] = []
let generations = 0
let namingGate: Promise<void> = Promise.resolve()

beforeAll(async () => {
  if (!E2E) return
  root = realpathSync(mkdtempSync(join(tmpdir(), 'session-naming-paseo-e2e-')))
  const dirs = {
    home: join(root, 'home'),
    paseo: join(root, 'paseo'),
    claude: join(root, 'claude'),
    codex: join(root, 'codex'),
    repo: join(root, 'repo'),
    stub: join(root, 'stub'),
    tmp: join(root, 'tmp'),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  mock = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: answer })
  proxy = net.createServer((socket) =>
    socket.once('data', (data) => {
      proxyHits.push(data.toString().split('\r\n')[0] ?? '')
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
    }),
  )
  const proxyPort = await listen(proxy)
  const daemonPort = await freePort()
  const base = `http://127.0.0.1:${mock.port}`
  const deadProxy = `http://127.0.0.1:${proxyPort}`

  writeFileSync(join(root, 'anthropic-api-key'), `${fileKey}\n`)
  writeFileSync(join(root, 'session-naming.json'), JSON.stringify({ apiKeyFile: join(root, 'anthropic-api-key') }))
  writeFileSync(join(dirs.stub, 'osascript'), `#!/bin/sh\necho osascript >> ${JSON.stringify(join(root, 'unexpected-calls'))}\nexit 0\n`)
  chmodSync(join(dirs.stub, 'osascript'), 0o755)
  writeFileSync(join(dirs.claude, 'settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: hook, timeout: 15 }] }] } }))
  writeFileSync(join(dirs.codex, 'config.toml'), `openai_base_url = "${base}/v1"\n`)
  writeFileSync(
    join(dirs.paseo, 'config.json'),
    JSON.stringify({
      version: 1,
      pluginsEnabled: true,
      daemon: { listen: `127.0.0.1:${daemonPort}`, relay: { enabled: false } },
      features: { dictation: { enabled: false }, voiceMode: { enabled: false }, webUi: { enabled: false } },
    }),
  )

  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !DENY.test(key))) as Record<string, string>
  env = {
    ...inherited,
    PATH: `${dirs.stub}:${process.env.PATH ?? ''}`,
    HOME: dirs.home,
    TMPDIR: dirs.tmp,
    PASEO_HOME: dirs.paseo,
    PASEO_LISTEN: `127.0.0.1:${daemonPort}`,
    PASEO_RELAY_ENABLED: 'false',
    CLAUDE_CONFIG_DIR: dirs.claude,
    CODEX_HOME: dirs.codex,
    ANTHROPIC_BASE_URL: base,
    ANTHROPIC_API_KEY: 'sk-synthetic-e2e',
    OPENAI_BASE_URL: `${base}/v1`,
    OPENAI_API_KEY: 'sk-synthetic-e2e',
    HTTP_PROXY: deadProxy,
    HTTPS_PROXY: deadProxy,
    ALL_PROXY: deadProxy,
    http_proxy: deadProxy,
    https_proxy: deadProxy,
    all_proxy: deadProxy,
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    SESSION_NAMING_STATE_DIR: join(root, 'state'),
    SESSION_NAMING_CONFIG: join(root, 'session-naming.json'),
    GIT_CONFIG_GLOBAL: join(dirs.home, '.gitconfig'),
  }
  sh(['git', 'init', '-q', '-b', 'main', dirs.repo])
  sh(['git', '-C', dirs.repo, '-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', 'commit', '-q', '--allow-empty', '-m', 'init'])

  daemon = spawn('paseo', ['daemon', 'run', '--home', dirs.paseo], { cwd: root, env, stdio: 'ignore', detached: true })
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline && paseo(['ls', '--json']).code !== 0) await Bun.sleep(300)
  if (paseo(['ls', '--json']).code !== 0) throw new Error(`isolated daemon did not start on ${env.PASEO_LISTEN}`)
}, 90_000)

afterAll(async () => {
  if (daemon?.pid !== undefined) {
    try {
      process.kill(-daemon.pid, 'SIGTERM')
    } catch {}
    await Bun.sleep(1500)
    try {
      process.kill(-daemon.pid, 'SIGKILL')
    } catch {}
  }
  mock?.stop(true)
  proxy?.close()
  if (root) {
    rmSync(join('/tmp', `claude-${process.getuid?.() ?? 0}`, join(root, 'repo').replace(/[^a-zA-Z0-9]/g, '-')), { force: true, recursive: true })
    if (process.env.SESSION_NAMING_PASEO_E2E_KEEP !== '1') rmSync(root, { force: true, recursive: true })
  }
})

test.skipIf(!E2E)('a blank workspace in workspaces.v2.json is named from the first prompt', async () => {
  const workspaceId = createWorkspace()
  expect(workspaceRecord(workspaceId)).toMatchObject({ file: 'workspaces.v2.json', title: null })

  const result = await runAndWait(workspaceId, 'please fix the blank workspace upload')

  expect(result).toMatchObject({ status: 'named', name: '🔴 blank-workspace-probe', source: 'api', workspace: 'renamed' })
  expect(workspaceRecord(workspaceId).title).toBe('blank-workspace-probe')
}, 120_000)

test.skipIf(!E2E)('a workspace title Paseo derived from the first prompt is replaced', async () => {
  const workspaceId = createWorkspace()
  const prompt = 'please fix the derived workspace upload'
  paseoOk(['workspace', 'rename', workspaceId, prompt])
  expect(workspaceRecord(workspaceId).title).toBe(prompt)

  const result = await runAndWait(workspaceId, prompt)

  expect(result).toMatchObject({ status: 'named', name: '🔴 derived-workspace-probe', workspace: 'renamed' })
  expect(workspaceRecord(workspaceId).title).toBe('derived-workspace-probe')
}, 120_000)

test.skipIf(!E2E)('a workspace Paseo creates and titles from the first prompt is renamed', async () => {
  const prompt = 'please fix the derived new workspace upload'
  const started = JSON.parse(paseoOk(['run', '--new-workspace', 'local', '--cwd', join(root, 'repo'), '--provider', 'claude', '--no-wait', '--json', prompt]))
  const workspaceId = (started.workspaceId ?? sessionAgent(started.agentId)?.workspaceId) as string
  const result = await waitForResult(started.agentId as string)

  expect(result).toMatchObject({ status: 'named', name: '🔴 derived-workspace-probe', workspace: 'renamed' })
  expect(workspaceRecord(workspaceId).title).toBe('derived-workspace-probe')
}, 120_000)

test.skipIf(!E2E)('a manual workspace title is kept', async () => {
  const workspaceId = createWorkspace()
  paseoOk(['workspace', 'rename', workspaceId, 'Release planning'])

  const result = await runAndWait(workspaceId, 'please fix the manual workspace upload')

  expect(result).toMatchObject({ status: 'named', name: '🔴 manual-workspace-probe', workspace: 'kept-manual' })
  expect(workspaceRecord(workspaceId).title).toBe('Release planning')
  expect(proxyHits).toEqual([])
  expect(namingPrompts).toHaveLength(4)
  expect(namingKeys).toEqual([fileKey, fileKey, fileKey, fileKey])
  expect(existsSync(join(root, 'unexpected-calls'))).toBe(false)
}, 120_000)

describe.skipIf(!E2E)('with the plugin that marks the temporary title', () => {
  let client: DaemonClient
  let openGate: () => void

  beforeAll(async () => {
    paseoOk(['plugin', 'install', plugin, '--id', 'title-e2e'])
    client = await connect()
  }, 60_000)

  afterAll(async () => {
    await client?.close()
  })

  beforeEach(() => {
    generations = 0
    namingGate = new Promise((open) => (openGate = open))
  })

  afterEach(() => openGate())

  async function create(source: 'directory' | 'worktree', prompt: string, title?: string): Promise<{ agentId: string; workspaceId: string }> {
    const repo = join(root, 'repo')
    const { agent, error, workspace } = await client.createWorkspace({
      source: source === 'directory' ? { kind: 'directory', path: repo } : { kind: 'worktree', cwd: repo, action: 'branch-off' },
      firstAgentContext: { attachments: [], prompt },
      agent: { config: { provider: 'claude', cwd: repo }, initialPrompt: prompt },
      ...(title === undefined ? {} : { title }),
    })
    if (!workspace || !agent) throw new Error(`no workspace: ${error}`)
    return { agentId: agent.id, workspaceId: workspace.id }
  }

  async function generatorDone(): Promise<void> {
    await waitFor(() => generations > 0, 'the title generator was not called')
    await Bun.sleep(3_000)
  }

  test('a directory workspace keeps the marked title past the generator and is then named', async () => {
    const { agentId, workspaceId } = await create('directory', 'please fix the marked upload\nin two places')
    const marked = 'please fix the marked upload (auto-generated)'
    expect(workspaceRecord(workspaceId)).toMatchObject({ title: marked, metadata: { [TITLE_KEY]: marked } })
    await generatorDone()
    expect(workspaceRecord(workspaceId).title).toBe(marked)
    openGate()

    expect(await waitForResult(agentId)).toMatchObject({ status: 'named', workspace: 'renamed' })
    expect(workspaceRecord(workspaceId)).toMatchObject({ title: 'marked-workspace-probe', metadata: { [TITLE_KEY]: marked } })
  }, 120_000)

  test('a worktree workspace gets the generated branch and our title', async () => {
    const line = `please fix the marked worktree ${'x'.repeat(28)}😀 upload`
    const { agentId, workspaceId } = await create('worktree', line)
    const marked = `${line.slice(0, 59)} (auto-generated)`
    expect(workspaceRecord(workspaceId)).toMatchObject({ title: marked, metadata: { [TITLE_KEY]: marked } })
    await generatorDone()
    const { cwd, title } = workspaceRecord(workspaceId)
    expect({ branch: sh(['git', '-C', cwd, 'branch', '--show-current']), title }).toEqual({ branch: 'generated-marked-branch', title: marked })
    openGate()

    expect(await waitForResult(agentId)).toMatchObject({ status: 'named', workspace: 'renamed' })
    expect(workspaceRecord(workspaceId).title).toBe('marked-workspace-probe')
  }, 120_000)

  test('a user rename before the name arrives stays', async () => {
    const { agentId, workspaceId } = await create('directory', 'please fix the marked rename')
    await generatorDone()
    paseoOk(['workspace', 'rename', workspaceId, 'Release planning'])
    openGate()

    expect(await waitForResult(agentId)).toMatchObject({ status: 'named', workspace: 'kept-manual' })
    expect(workspaceRecord(workspaceId).title).toBe('Release planning')
  }, 120_000)

  test('an explicit title stays without a stored string', async () => {
    const { agentId, workspaceId } = await create('directory', 'please fix the marked explicit title', 'Release planning')
    openGate()

    expect(await waitForResult(agentId)).toMatchObject({ status: 'named', workspace: 'kept-manual' })
    expect(workspaceRecord(workspaceId).title).toBe('Release planning')
    expect(workspaceRecord(workspaceId).metadata ?? {}).toEqual({})
  }, 120_000)

  test('a throwing hook fails the creation without our catch and not with it', async () => {
    paseoOk(['plugin', 'disable', 'title-e2e'])
    const source = { kind: 'directory' as const, path: join(root, 'repo') }
    const firstAgentContext = { attachments: [], prompt: 'please fix the marked failure' }
    const broken = "new Proxy(request, { get() { throw new Error('synthetic') } })"

    installHookPlugin('caught', `async ({ request }) => markTemporaryTitle({ request: ${broken} })`)
    const caught = await client.createWorkspace({ source, firstAgentContext })
    paseoOk(['plugin', 'disable', 'caught'])
    installHookPlugin('uncaught', `async ({ request }) => ({ ...request, title: ${broken}.title })`)
    const uncaught = await client.createWorkspace({ source, firstAgentContext })
    paseoOk(['plugin', 'disable', 'uncaught'])

    expect(caught.error).toBeNull()
    expect(workspaceRecord(caught.workspace?.id ?? '').metadata ?? {}).toEqual({})
    expect(paseoOk(['plugin', 'logs', 'caught'])).toContain('marking the temporary workspace title failed')
    expect(uncaught).toMatchObject({ workspace: null, error: expect.stringContaining('synthetic') })
  }, 120_000)
})

function installHookPlugin(id: string, handler: string): void {
  const dir = join(root, id)
  mkdirSync(join(dir, 'server'), { recursive: true })
  copyFileSync(join(plugin, 'server', 'temporary-title.ts'), join(dir, 'server', 'temporary-title.ts'))
  writeFileSync(join(dir, 'paseo-plugin.json'), JSON.stringify({ id, requirements: { paseo: '>=0.21.1' } }))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: id, private: true, type: 'module' }))
  writeFileSync(
    join(dir, 'index.server.ts'),
    `import { markTemporaryTitle } from './server/temporary-title'\n` +
      `export default function contribute(server) {\n  server.addHook('workspace.create.before', ${handler})\n  return () => {}\n}\n` +
      'void markTemporaryTitle\n',
  )
  paseoOk(['plugin', 'install', dir])
}

async function connect(): Promise<DaemonClient> {
  const listen = env.PASEO_LISTEN ?? ''
  const client = new DaemonClient({
    url: `ws://${listen}/ws`,
    clientId: `session-naming-e2e-${process.pid}`,
    clientType: 'cli',
    localCredential: async () => (await localCredentialOf({ home: join(root, 'paseo'), listen })) ?? undefined,
    reconnect: { enabled: false },
  })
  await client.connect()
  return client
}

async function waitFor(done: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 25_000
  while (!done()) {
    if (Date.now() > deadline) throw new Error(message)
    await Bun.sleep(100)
  }
}

async function answer(request: Request): Promise<Response> {
  const body = (request.method === 'POST' ? await request.json().catch(() => ({})) : {}) as Record<string, any>
  const text = JSON.stringify(body.messages ?? '')
  if (body.output_config?.format !== undefined) {
    namingPrompts.push(text)
    const marked = /marked/.test(text)
    if (marked) await namingGate
    namingKeys.push(request.headers.get('x-api-key'))
    const title = marked ? 'marked-workspace-probe' : /blank/.test(text) ? 'blank-workspace-probe' : /derived/.test(text) ? 'derived-workspace-probe' : 'manual-workspace-probe'
    return Response.json({ type: 'message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ title }) }] })
  }
  const generating = /Generate a title and a git branch name/.test(text) && /marked/.test(text)
  if (generating) generations++
  const reply = generating ? JSON.stringify({ title: 'Generated marked title', branch: 'generated-marked-branch' }) : 'ok'
  if (body.stream === true) {
    const events = [
      { type: 'message_start', message: { id: 'msg_s', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  }
  return Response.json({ id: 'msg_p', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: reply }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } })
}

function createWorkspace(): string {
  return JSON.parse(paseoOk(['workspace', 'create', '--isolation', 'local', '--path', join(root, 'repo'), '--json'])).workspaceId
}

async function runAndWait(workspaceId: string, prompt: string): Promise<Record<string, unknown>> {
  return waitForResult(JSON.parse(paseoOk(['run', '--workspace', workspaceId, '--provider', 'claude', '--no-wait', '--json', prompt])).agentId as string)
}

async function waitForResult(agentId: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const session = sessionOf(agentId)
    const path = session === undefined ? undefined : join(root, 'state', `claude-${session}`, 'result.json')
    if (path !== undefined && existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'))
    await Bun.sleep(250)
  }
  throw new Error(`no naming result for ${agentId}`)
}

function sessionOf(agentId: string): string | undefined {
  const record = sessionAgent(agentId)
  return record?.persistence?.nativeHandle ?? record?.persistence?.sessionId ?? record?.runtimeInfo?.sessionId
}

function sessionAgent(agentId: string): Record<string, any> | undefined {
  const file = findFile(join(root, 'paseo', 'agents'), `${agentId}.json`)
  return file === undefined ? undefined : JSON.parse(readFileSync(file, 'utf8'))
}

function workspaceRecord(workspaceId: string): { cwd: string; file: string; metadata?: unknown; title: string | null } {
  for (const file of ['workspaces.v2.json', 'workspaces.json']) {
    const path = join(root, 'paseo', 'projects', file)
    if (!existsSync(path)) continue
    const entry = JSON.parse(readFileSync(path, 'utf8')).find((candidate: { workspaceId: string }) => candidate.workspaceId === workspaceId)
    return { cwd: entry?.cwd, file, metadata: entry?.metadata, title: entry?.title ?? null }
  }
  throw new Error('no workspace registry')
}

function findFile(dir: string, name: string): string | undefined {
  if (!existsSync(dir)) return undefined
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      const found = findFile(path, name)
      if (found !== undefined) return found
    } else if (entry.name === name) return path
  }
  return undefined
}

function paseo(args: string[]): { code: number | null; stdout: string; stderr: string } {
  const result = Bun.spawnSync(['paseo', ...args], { cwd: root, env, stdout: 'pipe', stderr: 'pipe' })
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

function paseoOk(args: string[]): string {
  const result = paseo(args)
  if (result.code !== 0) throw new Error(`paseo ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

function sh(command: string[]): string {
  const result = Bun.spawnSync(command, { env, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(`${command.join(' ')} failed: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

function listen(server: net.Server): Promise<number> {
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done((server.address() as net.AddressInfo).port)))
}

async function freePort(): Promise<number> {
  const server = net.createServer()
  const port = await listen(server)
  await new Promise((done) => server.close(done))
  return port
}
