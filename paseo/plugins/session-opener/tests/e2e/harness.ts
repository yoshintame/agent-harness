import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { DaemonClient } from '@getpaseo/client/internal/daemon-client'
import type { PluginRpcContract } from '@getpaseo/plugin'
import type { input as ZodInput, output as ZodOutput, ZodType } from 'zod'

import { localCredentialOf } from '../../server/daemon-import'

export const E2E_ENABLED = process.env.SESSION_OPENER_E2E === '1'
export const PLUGIN_ID = 'session-opener-e2e'
const PASEO_VERSIONS = ['0.21.1', '0.21.5', '0.22.1']

const PLUGIN_DIR = resolve(import.meta.dir, '../..')
const RESERVED_PORTS = { first: 20_000, count: 12_000 }
const LAUNCH_ATTEMPTS = 5
const READY_TIMEOUT_MS = 60_000
const STOP_TIMEOUT_MS = 15_000
const INHERITED_ENV_DENYLIST = /^(PASEO_|CLAUDE_CONFIG_DIR$|CODEX_HOME$|SESSION_OPENER_|OPENAI_|ANTHROPIC_)/

export interface PaseoLayout {
  root: string
  home: string
  paseoHome: string
  claudeConfigDir: string
  claudeProjects: string
  codexHome: string
  work: string
}

export interface IsolatedPaseo {
  layout: PaseoLayout
  port: number
  pluginId: string
  client: DaemonClient
  rpc<Input extends ZodType, Output extends ZodType>(contract: PluginRpcContract<Input, Output>, input: ZodInput<Input>): Promise<ZodOutput<Output>>
  restart(): Promise<void>
  stop(): Promise<void>
  diagnostics(): Promise<string>
}

export function checkPreconditions(): void {
  const paseo = commandOutput('paseo', ['--version'])
  if (!PASEO_VERSIONS.includes(paseo)) throw new Error(`e2e needs paseo ${PASEO_VERSIONS.join(' or ')} on PATH, found ${paseo || 'none'}`)
  for (const tool of ['claude', 'codex', 'rg', 'git']) {
    if (commandOutput(tool, ['--version']) === '') throw new Error(`e2e needs ${tool} on PATH`)
  }
}

export function createLayout(): PaseoLayout {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'session-opener-e2e-')))
  const layout = {
    root,
    home: join(root, 'home'),
    paseoHome: join(root, 'paseo'),
    claudeConfigDir: join(root, 'claude'),
    claudeProjects: join(root, 'claude', 'projects'),
    codexHome: join(root, 'codex'),
    work: join(root, 'work'),
  }
  for (const dir of [layout.home, layout.paseoHome, layout.claudeProjects, join(layout.codexHome, 'sessions'), layout.work]) mkdirSync(dir, { recursive: true })

  return layout
}

export interface WebUi {
  distDir: string
}

export class DaemonProcesses {
  private readonly running = new Set<ChildProcess>()
  private readonly stops = new Map<ChildProcess, Promise<void>>()
  private readonly spawned: number[] = []
  private stopping: Promise<void> | null = null

  get closed(): boolean {
    return this.stopping !== null
  }

  pids(): number[] {
    return [...this.running].flatMap(({ pid }) => (pid === undefined ? [] : [pid]))
  }

  launched(): number[] {
    return [...this.spawned]
  }

  spawn(spawnDaemon: () => ChildProcess): ChildProcess {
    if (this.closed) throw new DaemonsStoppedError()
    const daemon = spawnDaemon()
    if (daemon.pid !== undefined) this.spawned.push(daemon.pid)
    this.running.add(daemon)
    daemon.once('exit', () => this.running.delete(daemon))

    return daemon
  }

  stop(daemon: ChildProcess): Promise<void> {
    const pending = this.stops.get(daemon)
    if (pending !== undefined) return pending
    const stopping = stopDaemon(daemon)
    this.stops.set(daemon, stopping)

    return stopping
  }

  stopAll(): Promise<void> {
    this.stopping ??= Promise.all([...new Set([...this.running, ...this.stops.keys()])].map((daemon) => this.stop(daemon))).then(() => undefined)

    return this.stopping
  }
}

export class DaemonsStoppedError extends Error {
  constructor() {
    super('the isolated daemons were stopped')
    this.name = 'DaemonsStoppedError'
  }
}

export interface StartIsolatedPaseoInput {
  layout?: PaseoLayout
  stubUrl: string
  pluginId?: string
  webUi?: WebUi | null
  daemons?: DaemonProcesses
}

export async function startIsolatedPaseo({ layout = createLayout(), stubUrl, pluginId = PLUGIN_ID, webUi = null, daemons = new DaemonProcesses() }: StartIsolatedPaseoInput): Promise<IsolatedPaseo> {
  const launched = await launchOnFreePort({ layout, stubUrl, webUi, daemons })
  const { port } = launched
  let { daemon } = launched
  let client = await connectClient({ layout, port, daemons }).catch(async (error: unknown) => {
    await daemons.stop(daemon)
    throw error
  })

  try {
    await client.patchDaemonConfig({ pluginsEnabled: true })
    const installed = await client.installDirectoryPlugin(PLUGIN_DIR, pluginId)
    if (installed.status !== 'running') throw new Error(`plugin ${pluginId} did not start: ${JSON.stringify(installed)}`)
  } catch (error) {
    await client.close().catch(() => undefined)
    await daemons.stop(daemon)
    throw error
  }

  async function stop() {
    await client.close().catch(() => undefined)
    await daemons.stop(daemon)
  }

  return {
    layout,
    port,
    pluginId,
    get client() {
      return client
    },
    rpc: async (contract, input) => contract.output.parse(await client.invokePluginRpc(pluginId, contract.name, contract.input.parse(input))),
    restart: async () => {
      await stop()
      daemon = await launchDaemon({ layout, port, stubUrl, webUi, daemons })
      client = await connectClient({ layout, port, daemons })
      await waitForPlugin({ client, pluginId, daemons })
    },
    stop,
    diagnostics: async () => {
      const logs = await client.getPluginLogs(pluginId).then(
        (entries) => entries.map(({ stream, message }) => `${stream}: ${message}`),
        (error: unknown) => [`plugin logs unavailable: ${String(error)}`],
      )
      const daemonLog = readFileOr(join(layout.root, 'daemon.log'), '').split('\n').slice(-60).join('\n')
      return [`plugin ${pluginId} logs:`, ...logs, `daemon output (tail) in ${layout.root}:`, daemonLog].join('\n')
    },
  }
}

export function removeLayout(layout: PaseoLayout): void {
  if (process.env.SESSION_OPENER_E2E_KEEP === '1') return
  rmSync(layout.root, { recursive: true, force: true })
}

interface LaunchInput {
  layout: PaseoLayout
  stubUrl: string
  webUi: WebUi | null
  daemons: DaemonProcesses
}

async function launchOnFreePort({ layout, stubUrl, webUi, daemons }: LaunchInput): Promise<{ port: number; daemon: ChildProcess }> {
  let lastError: unknown = null
  for (let attempt = 0; attempt < LAUNCH_ATTEMPTS; attempt++) {
    const port = await reservedFreePort()
    try {
      return { port, daemon: await launchDaemon({ layout, port, stubUrl, webUi, daemons }) }
    } catch (error) {
      lastError = error
      if (!String(error).includes('EADDRINUSE')) throw error
    }
  }

  throw new Error(`no free port for the isolated daemon after ${LAUNCH_ATTEMPTS} attempts`, { cause: lastError })
}

interface LaunchDaemonInput extends LaunchInput {
  port: number
}

async function launchDaemon({ layout, port, stubUrl, webUi, daemons }: LaunchDaemonInput): Promise<ChildProcess> {
  const listen = `127.0.0.1:${port}`
  writeDaemonConfig({ paseoHome: layout.paseoHome, listen, webUi })
  const logFile = join(layout.root, 'daemon.log')
  appendFileSync(logFile, `\n=== launch on ${listen} at ${new Date().toISOString()}\n`)
  const daemon = daemons.spawn(() =>
    spawn('paseo', ['daemon', 'run', '--home', layout.paseoHome], {
      cwd: layout.root,
      env: daemonEnvOf({ layout, listen, stubUrl }),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    }),
  )
  let output = ''
  const record = (data: Buffer) => {
    output += data.toString()
    appendFileSync(logFile, data)
  }
  daemon.stdout?.on('data', record)
  daemon.stderr?.on('data', record)
  const exited = new Promise<never>((_, reject) => daemon.once('exit', (code) => reject(new Error(`isolated daemon exited with ${code} before it listened on ${listen}:\n${output.slice(-4000)}`))))
  const deadline = Date.now() + READY_TIMEOUT_MS

  try {
    await Promise.race([exited, waitForPort({ port, deadline })])
  } catch (error) {
    await daemons.stop(daemon)
    throw error
  }
  exited.catch(() => undefined)

  return daemon
}

interface DaemonEnvInput {
  layout: PaseoLayout
  listen: string
  stubUrl: string
}

function daemonEnvOf({ layout, listen, stubUrl }: DaemonEnvInput): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !INHERITED_ENV_DENYLIST.test(key)))

  return {
    ...inherited,
    HOME: layout.home,
    PASEO_HOME: layout.paseoHome,
    PASEO_LISTEN: listen,
    PASEO_RELAY_ENABLED: 'false',
    CLAUDE_CONFIG_DIR: layout.claudeConfigDir,
    CODEX_HOME: layout.codexHome,
    OPENAI_BASE_URL: stubUrl,
    OPENAI_API_KEY: 'e2e-key',
    ANTHROPIC_BASE_URL: stubUrl,
    ANTHROPIC_API_KEY: 'e2e-key',
    GIT_CONFIG_GLOBAL: join(layout.home, '.gitconfig'),
    SESSION_OPENER_INDEX_MAX_AGE_MS: '0',
    SESSION_OPENER_DIRECTORY_MAX_AGE_MS: '0',
  }
}

interface DaemonConfigInput {
  paseoHome: string
  listen: string
  webUi: WebUi | null
}

function writeDaemonConfig({ paseoHome, listen, webUi }: DaemonConfigInput): void {
  const file = join(paseoHome, 'config.json')
  const existing = JSON.parse(readFileOr(file, '{}')) as Record<string, unknown>
  const config = {
    ...existing,
    version: 1,
    daemon: { ...(existing.daemon as object | undefined), listen, relay: { enabled: false } },
    features: { dictation: { enabled: false }, voiceMode: { enabled: false }, webUi: webUi === null ? { enabled: false } : { enabled: true, distDir: webUi.distDir } },
  }
  writeFileSync(file, JSON.stringify(config, null, 2))
}

interface ConnectClientInput {
  layout: PaseoLayout
  port: number
  daemons: DaemonProcesses
}

async function connectClient({ layout, port, daemons }: ConnectClientInput): Promise<DaemonClient> {
  const listen = `127.0.0.1:${port}`
  const deadline = Date.now() + READY_TIMEOUT_MS
  let lastError: unknown = null

  while (Date.now() < deadline) {
    if (daemons.closed) throw new DaemonsStoppedError()
    const client = new DaemonClient({
      url: `ws://${listen}/ws`,
      clientId: `session-opener-e2e-${process.pid}-${Date.now()}`,
      clientType: 'cli',
      localCredential: async () => (await localCredentialOf({ home: layout.paseoHome, listen })) ?? undefined,
      reconnect: { enabled: false },
    })
    try {
      await client.connect()
      const expectedId = readFileOr(join(layout.paseoHome, 'server-id'), '').trim()
      if (!expectedId || client.getLastServerInfoMessage()?.serverId !== expectedId) {
        throw new Error(`unexpected daemon identity on ${listen}; expected the server-id from ${layout.paseoHome}`)
      }
      return client
    } catch (error) {
      lastError = error
      await client.close().catch(() => undefined)
      await sleep(250)
    }
  }

  throw new Error(`could not connect to the isolated daemon on ${listen}`, { cause: lastError })
}

interface WaitForPluginInput {
  client: DaemonClient
  pluginId: string
  daemons: DaemonProcesses
}

async function waitForPlugin({ client, pluginId, daemons }: WaitForPluginInput): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (daemons.closed) throw new DaemonsStoppedError()
    const plugins = await client.listPlugins()
    if (plugins.some(({ id, status }) => id === pluginId && status === 'running')) return
    await sleep(250)
  }

  throw new Error(`plugin ${pluginId} was not running after the daemon restart`)
}

async function stopDaemon(daemon: ChildProcess): Promise<void> {
  if (daemon.pid === undefined || daemon.exitCode !== null || daemon.signalCode !== null) return
  const tree = processTreeOf(daemon.pid)

  const exited = new Promise<void>((resolveExit) => daemon.once('exit', () => resolveExit()))
  signalGroup(daemon.pid, 'SIGTERM')
  const stopped = await Promise.race([exited.then(() => true), sleep(STOP_TIMEOUT_MS).then(() => false)])
  if (!stopped && daemon.exitCode === null && daemon.signalCode === null) {
    signalGroup(daemon.pid, 'SIGKILL')
    await exited
  }

  const treeDeadline = Date.now() + STOP_TIMEOUT_MS
  while (stillRunning(tree).length > 0 && Date.now() < treeDeadline) await sleep(100)
  for (const { pid } of stillRunning(tree)) signalProcess(pid, 'SIGKILL')
}

export interface ProcessEntry {
  pid: number
  ppid: number
  started: string
}

export function processTreeOf(root: number): ProcessEntry[] {
  const table = processTable()
  const tree = table.filter(({ pid }) => pid === root)
  for (let frontier = [root]; frontier.length > 0; ) {
    const children = table.filter(({ ppid }) => frontier.includes(ppid))
    tree.push(...children)
    frontier = children.map(({ pid }) => pid)
  }

  return tree
}

export function stillRunning(tree: ProcessEntry[]): ProcessEntry[] {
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

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  signalProcess(-pid, signal)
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

interface WaitForPortInput {
  port: number
  deadline: number
}

async function waitForPort({ port, deadline }: WaitForPortInput): Promise<void> {
  while (Date.now() < deadline) {
    if (await canConnect(port)) return
    await sleep(200)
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

function readFileOr(file: string, fallback: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return fallback
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}
