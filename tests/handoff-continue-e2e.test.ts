import { afterAll, beforeAll, expect, test } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const E2E = process.env.HANDOFF_CONTINUE_E2E === '1'
const skills = resolve(import.meta.dir, '..', '.apm', 'skills')
const successor = join(skills, 'handoff-continue', 'scripts', 'successor.ts')
const INHERITED_DENY = /^(PASEO_|CLAUDE_CONFIG_DIR$|CODEX_HOME$|CLAUDE_CODE_SESSION_ID$|CODEX_THREAD_ID$|ANTHROPIC_|OPENAI_|AGENT_HARNESS_CHILD$)/
const BODY = '# Init: continue test-task\n\nSynthetic body.\n'

interface Agent {
  id: string
  name: string | null
  workspaceId: string
  labels: Record<string, string>
}

let root = ''
let daemon: ChildProcess | null = null
let baseEnv: Record<string, string> = {}
let workspaces: string[] = []

beforeAll(async () => {
  if (!E2E) return
  root = realpathSync(mkdtempSync(join(tmpdir(), 'handoff-continue-e2e-')))
  const port = await freePort()
  const paths = { home: join(root, 'home'), paseo: join(root, 'paseo'), claude: join(root, 'claude'), codex: join(root, 'codex'), repo: join(root, 'work', 'my repo') }
  for (const dir of Object.values(paths)) mkdirSync(dir, { recursive: true })
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !INHERITED_DENY.test(key))) as Record<string, string>
  baseEnv = {
    ...inherited,
    HOME: paths.home,
    PASEO_HOME: paths.paseo,
    PASEO_LISTEN: `127.0.0.1:${port}`,
    PASEO_RELAY_ENABLED: 'false',
    CLAUDE_CONFIG_DIR: paths.claude,
    CODEX_HOME: paths.codex,
    ANTHROPIC_API_KEY: 'e2e-key',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
    OPENAI_API_KEY: 'e2e-key',
    OPENAI_BASE_URL: 'http://127.0.0.1:1',
    GIT_CONFIG_GLOBAL: join(paths.home, '.gitconfig'),
  }
  writeFileSync(
    join(paths.paseo, 'config.json'),
    JSON.stringify({ version: 1, daemon: { listen: baseEnv.PASEO_LISTEN, relay: { enabled: false } }, features: { dictation: { enabled: false }, voiceMode: { enabled: false }, webUi: { enabled: false } } }),
  )
  sh(['git', 'init', '-q', '-b', 'main', paths.repo])
  sh(['git', '-C', paths.repo, '-c', 'user.email=e2e@example.com', '-c', 'user.name=e2e', 'commit', '-q', '--allow-empty', '-m', 'init'])

  daemon = spawn('paseo', ['daemon', 'run', '--home', paths.paseo], { cwd: root, env: baseEnv, stdio: ['ignore', 'ignore', 'ignore'], detached: true })
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline && paseo(['ls', '--json']).code !== 0) await Bun.sleep(300)
  if (paseo(['ls', '--json']).code !== 0) throw new Error(`isolated daemon did not start on ${baseEnv.PASEO_LISTEN}`)

  workspaces = [0, 1].map(() => JSON.parse(paseoOk(['workspace', 'create', '--isolation', 'local', '--path', paths.repo, '--json'])).workspaceId)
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
  if (root && process.env.HANDOFF_CONTINUE_E2E_KEEP !== '1') rmSync(root, { recursive: true, force: true })
})

test.skipIf(!E2E)(
  'two continuations land in the source workspace among two on the same cwd, and a relaunch is refused',
  async () => {
    const [w1, w2] = workspaces as [string, string]
    const source = await startAgent(w1, '🔴 test-task')
    await startAgent(w2, '🔴 test-task #6')

    const asSource = { CLAUDE_CODE_SESSION_ID: await sessionOf(source), PASEO_AGENT_ID: source, PASEO_WORKSPACE_ID: w1 }
    const first = create('continue-test-task', asSource)
    expect(first.name).toBe('🔴 test-task #2')
    const launched = run([successor, 'launch', first.path], asSource)
    expect(launched.code).toBe(0)
    const second = JSON.parse(launched.stdout).agentId as string

    const asSecond = { CLAUDE_CODE_SESSION_ID: await sessionOf(second), PASEO_AGENT_ID: second, PASEO_WORKSPACE_ID: w1 }
    const next = create('continue-test-task-again', asSecond)
    expect(next.name).toBe('🔴 test-task #3')
    expect(run([successor, 'launch', next.path], asSecond).code).toBe(0)

    const relaunch = run([successor, 'launch', first.path], asSource)
    expect(relaunch.code).toBe(3)

    const agents = listAgents()
    expect(agents.filter((a) => a.workspaceId === w1).map((a) => a.name).sort()).toEqual(['🔴 test-task', '🔴 test-task #2', '🔴 test-task #3'])
    expect(agents.filter((a) => a.workspaceId === w2).map((a) => a.name)).toEqual(['🔴 test-task #6'])
    const successors = agents.filter((a) => a.labels.handoff !== undefined)
    expect(successors.length).toBe(2)
    expect(successors.map((a) => Object.keys(a.labels))).toEqual([['handoff'], ['handoff']])
    const listed = JSON.parse(paseoOk(['workspace', 'ls', '--background', '--json'])) as { workspaceId: string }[]
    expect(listed.map((w) => w.workspaceId).sort()).toEqual([w1, w2].sort())
  },
  120_000,
)

function create(slug: string, session: Record<string, string>): { path: string; name: string } {
  const r = run([successor, 'create', slug], session)
  if (r.code !== 0) throw new Error(`create failed (${r.code}): ${r.stderr}`)
  const [path, name] = r.stdout.trimEnd().split('\n') as [string, string]
  writeFileSync(path, readFileSync(path, 'utf8').replace('<!-- handoff body -->', BODY))
  return { path, name }
}

async function startAgent(workspaceId: string, title: string): Promise<string> {
  const out = JSON.parse(paseoOk(['run', '--workspace', workspaceId, '--title', title, '--provider', 'claude', '--no-wait', '--json', 'synthetic e2e agent']))
  return out.agentId as string
}

async function sessionOf(agentId: string): Promise<string> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const file = findAgentFile(join(baseEnv.PASEO_HOME!, 'agents'), `${agentId}.json`)
    if (file !== null) {
      const record = JSON.parse(readFileSync(file, 'utf8'))
      const id = record.persistence?.nativeHandle ?? record.persistence?.sessionId
      if (typeof id === 'string') return id
    }
    await Bun.sleep(250)
  }
  throw new Error(`no provider session recorded for ${agentId}`)
}

function findAgentFile(dir: string, name: string): string | null {
  if (!existsSync(dir)) return null
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      const found = findAgentFile(path, name)
      if (found !== null) return found
    } else if (entry.name === name) return path
  }
  return null
}

function listAgents(): Agent[] {
  return JSON.parse(paseoOk(['ls', '-a', '-g', '--json'])).map((a: Agent) => ({ id: a.id, name: a.name, workspaceId: a.workspaceId, labels: a.labels ?? {} }))
}

function run(args: string[], session: Record<string, string>) {
  const proc = Bun.spawnSync([process.execPath, ...args], { cwd: join(root, 'work', 'my repo'), env: { ...baseEnv, ...session }, stdout: 'pipe', stderr: 'pipe' })
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

function paseo(args: string[]) {
  const proc = Bun.spawnSync(['paseo', ...args], { cwd: root, env: baseEnv, stdout: 'pipe', stderr: 'pipe' })
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

function paseoOk(args: string[]): string {
  const r = paseo(args)
  if (r.code !== 0) throw new Error(`paseo ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout
}

function sh(cmd: string[]): void {
  const r = Bun.spawnSync(cmd, { env: baseEnv, stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`${cmd.join(' ')} failed: ${r.stderr.toString()}`)
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => (typeof address === 'object' && address !== null ? resolvePort(address.port) : reject(new Error('no port'))))
    })
  })
}
