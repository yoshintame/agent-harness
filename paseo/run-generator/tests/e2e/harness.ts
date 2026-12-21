import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'

import type { Sandbox } from '../fixtures'

export const E2E_ENABLED = process.env.PASEO_RUN_GENERATOR_E2E === '1'
export const APP_DIST = process.env.PASEO_APP_DIST ?? '/Applications/Paseo.app/Contents/Resources/app-dist'

const PORT_RANGE = { first: 33_000, count: 8_000 }
const READY_TIMEOUT_MS = 60_000
const STOP_TIMEOUT_MS = 15_000

export interface PaseoLayout {
  paseoHome: string
  claudeConfigDir: string
  codexHome: string
  log: string
}

export interface IsolatedDaemon {
  port: number
  layout: PaseoLayout
  env: NodeJS.ProcessEnv
  serverId: string
  cli(args: string[]): string
  cliJson<T>(args: string[]): T
  stop(): Promise<void>
  logTail(): string
}

export function layoutOf(sandbox: Sandbox): PaseoLayout {
  const layout = {
    paseoHome: join(sandbox.root, 'paseo'),
    claudeConfigDir: join(sandbox.root, 'claude'),
    codexHome: join(sandbox.root, 'codex'),
    log: join(sandbox.root, 'daemon.log'),
  }
  for (const dir of [layout.paseoHome, layout.claudeConfigDir, layout.codexHome]) mkdirSync(dir, { recursive: true })
  return layout
}

export interface ReadinessProbe {
  listen: string
  pid: number
  cli(args: string[]): string
}

interface StartIsolatedDaemonInput {
  sandbox: Sandbox
  ready?(probe: ReadinessProbe): Promise<void>
}

export async function startIsolatedDaemon({ sandbox, ready = waitUntilServing }: StartIsolatedDaemonInput): Promise<IsolatedDaemon> {
  const layout = layoutOf(sandbox)
  const port = await freePort()
  const listen = `127.0.0.1:${port}`
  if (listen === '127.0.0.1:6767') throw new Error('refusing the default Paseo port')
  writeFileSync(
    join(layout.paseoHome, 'config.json'),
    JSON.stringify(
      {
        version: 1,
        daemon: { listen, relay: { enabled: false } },
        features: { dictation: { enabled: false }, voiceMode: { enabled: false }, webUi: { enabled: true, distDir: APP_DIST } },
      },
      null,
      2,
    ),
  )
  const env: NodeJS.ProcessEnv = {
    ...sandbox.env,
    PASEO_HOME: layout.paseoHome,
    PASEO_LISTEN: listen,
    PASEO_RELAY_ENABLED: 'false',
    CLAUDE_CONFIG_DIR: layout.claudeConfigDir,
    CODEX_HOME: layout.codexHome,
    SHELL: '/bin/sh',
  }
  const daemon = spawn('paseo', ['daemon', 'run', '--home', layout.paseoHome], { cwd: sandbox.root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  const stop = () => stopProcessTree(daemon)
  const record = (data: Buffer) => appendFileSync(layout.log, data)
  daemon.stdout?.on('data', record)
  daemon.stderr?.on('data', record)
  const exited = new Promise<never>((_, reject) => daemon.once('exit', (code) => reject(new Error(`isolated daemon exited with ${code}:\n${tail(layout.log)}`))))
  exited.catch(() => undefined)
  const cli = (args: string[]) =>
    execFileSync('paseo', ['--host', listen, ...args], { cwd: sandbox.root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })

  try {
    const pid = daemon.pid
    if (pid === undefined) throw new Error('paseo daemon run did not start')
    const serverId = await Promise.race([
      exited,
      (async () => {
        await waitForPort(port)
        const id = await waitForServerId(layout.paseoHome)
        await ready({ listen, pid, cli })
        return id
      })(),
    ])

    return {
      port,
      layout,
      env,
      serverId,
      cli,
      cliJson: <T>(args: string[]) => JSON.parse(cli([...args, '--json'])) as T,
      stop,
      logTail: () => tail(layout.log),
    }
  } catch (error) {
    await stop()
    throw error
  }
}

async function waitUntilServing({ listen, cli }: ReadinessProbe): Promise<void> {
  await waitFor({ what: 'daemon health', timeoutMs: READY_TIMEOUT_MS, probe: async () => ((await fetch(`http://${listen}/api/health`)).ok ? true : null) })
  await waitFor({ what: 'daemon websocket', timeoutMs: READY_TIMEOUT_MS, probe: () => (cli(['project', 'ls', '--json']) ? true : null) })
}

async function waitForServerId(paseoHome: string): Promise<string> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    const id = readOr(join(paseoHome, 'server-id'), '').trim()
    if (id !== '') return id
    await sleep(200)
  }
  throw new Error(`no server-id in ${paseoHome}`)
}

async function stopProcessTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  const tree = processTreeOf(child.pid)
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  signal(-child.pid, 'SIGTERM')
  const stopped = await Promise.race([exited.then(() => true), sleep(STOP_TIMEOUT_MS).then(() => false)])
  if (!stopped) {
    signal(-child.pid, 'SIGKILL')
    await exited
  }
  const deadline = Date.now() + STOP_TIMEOUT_MS
  while (stillRunning(tree).length > 0 && Date.now() < deadline) await sleep(100)
  for (const { pid } of stillRunning(tree)) signal(pid, 'SIGKILL')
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
  const startedByPid = new Map(processTable().map(({ pid, started }) => [pid, started]))
  return tree.filter(({ pid, started }) => startedByPid.get(pid) === started)
}

function processTable(): ProcessEntry[] {
  return execFileSync('ps', ['-axo', 'pid=,ppid=,lstart='], { encoding: 'utf8' })
    .split('\n')
    .flatMap((line) => {
      const [pid, ppid, ...started] = line.trim().split(/\s+/)
      return pid === undefined || ppid === undefined || started.length === 0 ? [] : [{ pid: Number(pid), ppid: Number(ppid), started: started.join(' ') }]
    })
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name)
  } catch {
    return
  }
}

export async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = PORT_RANGE.first + Math.floor(Math.random() * PORT_RANGE.count)
    if (await isPortFree(port)) return port
  }
  throw new Error('no free port in the e2e range')
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

async function waitForPort(port: number): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (await canConnect(port)) return
    await sleep(200)
  }
  throw new Error(`nothing listened on ${port} within ${READY_TIMEOUT_MS} ms`)
}

export function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

interface WaitForInput<T> {
  what: string
  timeoutMs?: number
  probe(): Promise<T | null> | T | null
}

export async function waitFor<T>({ what, timeoutMs = 30_000, probe }: WaitForInput<T>): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value !== null) return value
    } catch (error) {
      lastError = error
    }
    await sleep(250)
  }
  throw new Error(`timed out waiting for ${what}`, { cause: lastError })
}

function tail(file: string): string {
  return readOr(file, '').split('\n').slice(-80).join('\n')
}

function readOr(file: string, fallback: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return fallback
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
