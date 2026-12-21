import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPaseoApi, type PaseoApi } from '@getpaseo/client'
import { DaemonClient } from '@getpaseo/client/internal/daemon-client'

const APP = '/Applications/Paseo.app/Contents'
const HELPER = `${APP}/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)`
const RUNNER = `${APP}/Resources/app.asar.unpacked/dist/daemon/node-entrypoint-runner.js`
const CLI_ENTRYPOINT = `${APP}/Resources/app.asar/node_modules/@getpaseo/cli/dist/index.js`
export const PASEO_CLI = `${APP}/Resources/bin/paseo`
export const PASEO_VERSIONS = ['0.21.1', '0.21.5', '0.22.1'] as const
export type PaseoVersion = (typeof PASEO_VERSIONS)[number]
const RESERVED_PORTS = { first: 20_000, count: 12_000 }
const READY_TIMEOUT_MS = 60_000
const STOP_TIMEOUT_MS = 15_000
const INHERITED_ENV_DENYLIST = /^(PASEO_|CLAUDE|CODEX_|OPENAI_|ANTHROPIC_|AGENT_HARNESS|HEAVY_DIR$|REVIEW_)/
const BUILTIN_PROVIDERS = ['claude', 'codex', 'copilot', 'opencode', 'pi', 'omp']

export interface IsolatedLayout {
  root: string
  home: string
  paseoHome: string
  heavy: string
  work: string
}

export interface IsolatedPaseo {
  layout: IsolatedLayout
  listen: string
  serverId: string
  client: DaemonClient
  api: PaseoApi
  env: NodeJS.ProcessEnv
  stop: () => Promise<number[]>
}

export function checkPreconditions(): PaseoVersion {
  const version = commandOutput(PASEO_CLI, ['--version'])
  const known = PASEO_VERSIONS.find((candidate) => candidate === version)
  if (known === undefined) throw new Error(`e2e needs Paseo ${PASEO_VERSIONS.join(' or ')} at ${PASEO_CLI}, found ${version || 'none'}`)
  if (!existsSync(HELPER)) throw new Error(`e2e needs the Paseo helper at ${HELPER}`)

  return known
}

export function createLayout(): IsolatedLayout {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'paseo-placement-e2e-')))
  const layout = { root, home: join(root, 'home'), paseoHome: join(root, 'paseo'), heavy: join(root, 'heavy'), work: join(root, 'work') }
  for (const dir of [layout.home, layout.paseoHome, layout.work]) mkdirSync(dir, { recursive: true })

  return layout
}

export function removeLayout(layout: IsolatedLayout): void {
  if (process.env.PASEO_PLACEMENT_E2E_KEEP === '1') return
  rmSync(layout.root, { recursive: true, force: true })
}

export async function startIsolatedPaseo(layout: IsolatedLayout, webUiDistDir: string | null = null): Promise<IsolatedPaseo> {
  const port = await reservedFreePort()
  const listen = `127.0.0.1:${port}`
  writeConfig({ paseoHome: layout.paseoHome, listen, webUiDistDir })
  const env = isolatedEnv({ layout, listen })
  const logFile = join(layout.root, 'daemon.log')
  const daemon = spawn(HELPER, ['--disable-warning=DEP0040', RUNNER, 'node-script', CLI_ENTRYPOINT, 'daemon', 'run', '--home', layout.paseoHome], {
    cwd: layout.root,
    env: { ...env, ELECTRON_RUN_AS_NODE: '1', PASEO_NODE_ENV: 'development', PASEO_CLI },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  const record = (data: Buffer) => appendFileSync(logFile, data)
  daemon.stdout?.on('data', record)
  daemon.stderr?.on('data', record)
  const stop = () => stopDaemon(daemon)

  try {
    await waitForPort({ port, daemon })
    const client = await connectClient({ layout, listen })
    const serverId = client.getLastServerInfoMessage()?.serverId ?? ''
    const api = createPaseoApi(client)

    return {
      layout,
      listen,
      serverId,
      client,
      api,
      env,
      stop: async () => {
        await api.dispose().catch(() => undefined)
        await client.close().catch(() => undefined)
        return stop()
      },
    }
  } catch (error) {
    await stop()
    throw new Error(`isolated Paseo did not start, log in ${logFile}:\n${readFileOr(logFile).slice(-3000)}`, { cause: error })
  }
}

interface IsolatedEnvInput {
  layout: IsolatedLayout
  listen: string
}

function isolatedEnv({ layout, listen }: IsolatedEnvInput): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !INHERITED_ENV_DENYLIST.test(key)))

  return {
    ...inherited,
    HOME: layout.home,
    PASEO_HOME: layout.paseoHome,
    PASEO_LISTEN: listen,
    PASEO_RELAY_ENABLED: 'false',
    CLAUDE_CONFIG_DIR: join(layout.home, '.claude'),
    CODEX_HOME: join(layout.home, '.codex'),
    GIT_CONFIG_GLOBAL: join(layout.home, '.gitconfig'),
  }
}

function writeConfig({ paseoHome, listen, webUiDistDir }: { paseoHome: string; listen: string; webUiDistDir: string | null }): void {
  const providers = Object.fromEntries(BUILTIN_PROVIDERS.map((provider) => [provider, { enabled: false }]))
  const config = {
    version: 1,
    daemon: { listen, relay: { enabled: false } },
    features: {
      dictation: { enabled: false },
      voiceMode: { enabled: false },
      webUi: webUiDistDir === null ? { enabled: false } : { enabled: true, distDir: webUiDistDir },
    },
    agents: { providers },
  }
  writeFileSync(join(paseoHome, 'config.json'), JSON.stringify(config, null, 2))
}

async function connectClient({ layout, listen }: { layout: IsolatedLayout; listen: string }): Promise<DaemonClient> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  let lastError: unknown = null

  while (Date.now() < deadline) {
    const client = new DaemonClient({
      url: `ws://${listen}/ws`,
      clientId: `paseo-placement-e2e-${process.pid}-${Date.now()}`,
      clientType: 'cli',
      reconnect: { enabled: false },
    })
    try {
      await client.connect()
      const expectedId = readFileOr(join(layout.paseoHome, 'server-id')).trim()
      if (!expectedId || client.getLastServerInfoMessage()?.serverId !== expectedId) {
        throw new Error(`unexpected daemon identity on ${listen}; expected the server-id from ${layout.paseoHome}`)
      }
      return client
    } catch (error) {
      lastError = error
      await client.close().catch(() => undefined)
      await Bun.sleep(250)
    }
  }

  throw new Error(`could not connect to the isolated daemon on ${listen}`, { cause: lastError })
}

async function stopDaemon(daemon: ChildProcess): Promise<number[]> {
  if (daemon.pid === undefined) return []
  const tree = processTreeOf(daemon.pid)
  if (daemon.exitCode === null && daemon.signalCode === null) {
    const exited = new Promise<void>((resolveExit) => daemon.once('exit', () => resolveExit()))
    signalProcess(-daemon.pid, 'SIGTERM')
    const stopped = await Promise.race([exited.then(() => true), Bun.sleep(STOP_TIMEOUT_MS).then(() => false)])
    if (!stopped) {
      signalProcess(-daemon.pid, 'SIGKILL')
      await exited
    }
  }

  const deadline = Date.now() + STOP_TIMEOUT_MS
  while (stillRunning(tree).length > 0 && Date.now() < deadline) await Bun.sleep(100)
  for (const { pid } of stillRunning(tree)) signalProcess(pid, 'SIGKILL')
  await Bun.sleep(200)

  return stillRunning(tree).map(({ pid }) => pid)
}

interface ProcessEntry {
  pid: number
  ppid: number
  started: string
}

function processTreeOf(root: number): ProcessEntry[] {
  const table = processTable()
  const tree = table.filter(({ pid }) => pid === root)
  for (let frontier = [root]; frontier.length > 0; ) {
    const children = table.filter(({ ppid }) => frontier.includes(ppid))
    tree.push(...children)
    frontier = children.map(({ pid }) => pid)
  }

  return tree
}

function stillRunning(tree: ProcessEntry[]): ProcessEntry[] {
  const running = new Map(processTable().map((entry) => [entry.pid, entry.started]))

  return tree.filter(({ pid, started }) => running.get(pid) === started)
}

function processTable(): ProcessEntry[] {
  return commandOutput('ps', ['-axo', 'pid=,ppid=,lstart='])
    .split('\n')
    .flatMap((line) => {
      const [pid, ppid, ...started] = line.trim().split(/\s+/)
      return pid === undefined || ppid === undefined || started.length === 0 ? [] : [{ pid: Number(pid), ppid: Number(ppid), started: started.join(' ') }]
    })
}

function signalProcess(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal)
  } catch {
    return
  }
}

async function reservedFreePort(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = RESERVED_PORTS.first + Math.floor(Math.random() * RESERVED_PORTS.count)
    if (await isPortFree(port)) return port
  }

  throw new Error('no free port in the reserved range')
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolveFree) => {
    const server = net.createServer()
    server.once('error', () => resolveFree(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolveFree(true)))
  })
}

async function waitForPort({ port, daemon }: { port: number; daemon: ChildProcess }): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (daemon.exitCode !== null || daemon.signalCode !== null) throw new Error(`isolated daemon exited with ${daemon.exitCode ?? daemon.signalCode}`)
    if (await canConnect(port)) return
    await Bun.sleep(200)
  }

  throw new Error(`isolated daemon did not listen on ${port} within ${READY_TIMEOUT_MS} ms`)
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolveConnect) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    socket.once('connect', () => {
      socket.destroy()
      resolveConnect(true)
    })
    socket.once('error', () => resolveConnect(false))
  })
}

function commandOutput(command: string, args: string[]): string {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

function readFileOr(file: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}
