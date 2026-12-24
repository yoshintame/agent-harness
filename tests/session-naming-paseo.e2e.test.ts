import { afterAll, beforeAll, expect, test } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const E2E = process.env.SESSION_NAMING_PASEO_E2E === '1'
const hook = resolve(import.meta.dir, '../shared/hooks/session-title.sh')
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
  writeFileSync(join(dirs.stub, 'op'), `#!/bin/sh\necho op >> ${JSON.stringify(join(root, 'unexpected-calls'))}\nexit 1\n`)
  writeFileSync(join(dirs.stub, 'osascript'), `#!/bin/sh\necho osascript >> ${JSON.stringify(join(root, 'unexpected-calls'))}\nexit 0\n`)
  for (const name of ['op', 'osascript']) chmodSync(join(dirs.stub, name), 0o755)
  writeFileSync(join(dirs.claude, 'settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: hook, timeout: 15 }] }] } }))
  writeFileSync(join(dirs.codex, 'config.toml'), `openai_base_url = "${base}/v1"\n`)
  writeFileSync(
    join(dirs.paseo, 'config.json'),
    JSON.stringify({
      version: 1,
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
    SESSION_NAMING_API_KEY_FILE: join(root, 'anthropic-api-key'),
    SESSION_NAMING_STATE_DIR: join(root, 'state'),
    SESSION_NAMING_CONFIG: join(root, 'no-config.json'),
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

async function answer(request: Request): Promise<Response> {
  const body = (request.method === 'POST' ? await request.json().catch(() => ({})) : {}) as Record<string, any>
  const text = JSON.stringify(body.messages ?? '')
  if (body.output_config?.format !== undefined) {
    namingPrompts.push(text)
    namingKeys.push(request.headers.get('x-api-key'))
    const title = /blank/.test(text) ? 'blank-workspace-probe' : /derived/.test(text) ? 'derived-workspace-probe' : 'manual-workspace-probe'
    return Response.json({ type: 'message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ title }) }] })
  }
  if (body.stream === true) {
    const events = [
      { type: 'message_start', message: { id: 'msg_s', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  }
  return Response.json({ id: 'msg_p', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } })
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

function workspaceRecord(workspaceId: string): { file: string; title: string | null } {
  for (const file of ['workspaces.v2.json', 'workspaces.json']) {
    const path = join(root, 'paseo', 'projects', file)
    if (!existsSync(path)) continue
    const entry = JSON.parse(readFileSync(path, 'utf8')).find((candidate: { workspaceId: string }) => candidate.workspaceId === workspaceId)
    return { file, title: entry?.title ?? null }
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

function sh(command: string[]): void {
  const result = Bun.spawnSync(command, { env, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(`${command.join(' ')} failed: ${result.stderr.toString()}`)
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
