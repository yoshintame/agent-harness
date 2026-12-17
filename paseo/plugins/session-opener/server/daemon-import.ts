import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { DaemonClient } from '@getpaseo/client/internal/daemon-client'
import { z } from 'zod'

import type { Provider } from '../shared/contracts'

const DEFAULT_PORT = '6767'
const CONNECT_TIMEOUT_MS = 5000
const LOCAL_CREDENTIAL_FILE = 'local-credential'
const DAEMON_LOCK_FILE = 'paseo.pid'
const LOCAL_CREDENTIAL = /^[A-Za-z0-9_-]{43}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '0.0.0.0', 'localhost', '[::1]', '[::]'])

const persistedConfigSchema = z.object({ daemon: z.object({ listen: z.string().min(1).optional() }).optional() })
const daemonLockSchema = z.object({ listen: z.string() })

export interface ImportRequest {
  provider: Provider
  sessionId: string
  cwd: string
  workspaceId: string
  timeoutMs: number
}

export interface DaemonConnection {
  importSession(request: ImportRequest): Promise<string>
}

export class ImportTimeoutError extends Error {
  public constructor(timeoutMs: number) {
    super(`the Paseo daemon did not finish the import within ${Math.round(timeoutMs / 1000)} s`)
    this.name = 'ImportTimeoutError'
  }
}

export async function withDaemonConnection<T>(use: (connection: DaemonConnection) => Promise<T>): Promise<T> {
  const home = paseoHomeOf(process.env)
  const listen = await daemonListenOf(process.env)
  const url = `ws://${listen}/ws`
  const daemon = new DaemonClient({
    url,
    clientId: `session-opener-${process.pid}`,
    clientType: 'cli',
    password: process.env.PASEO_PASSWORD || undefined,
    localCredential: async () => (await localCredentialOf({ home, listen })) ?? undefined,
  })
  await Promise.race([daemon.connect(), rejectAfter(CONNECT_TIMEOUT_MS)]).catch(async (error: unknown) => {
    const refused = daemon.authFailureReason
    await daemon.close().catch(() => undefined)
    if (refused !== null) throw new Error(authFailureTextOf({ url, home }), { cause: error })
    throw new Error(`Paseo daemon unreachable at ${url}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  })

  try {
    return await use({
      importSession: async ({ provider, sessionId, cwd, workspaceId, timeoutMs }) => {
        const agent = await Promise.race([daemon.importAgent({ provider, sessionId, cwd, workspaceId }), rejectAfter(timeoutMs, () => new ImportTimeoutError(timeoutMs))])
        return agent.id
      },
    })
  } finally {
    await daemon.close().catch(() => undefined)
  }
}

export async function daemonUrlOf(env: NodeJS.ProcessEnv): Promise<string> {
  return `ws://${await daemonListenOf(env)}/ws`
}

async function daemonListenOf(env: NodeJS.ProcessEnv): Promise<string> {
  const listen = env.PASEO_LISTEN ?? (await persistedListenOf(env)) ?? `127.0.0.1:${env.PORT ?? DEFAULT_PORT}`
  const [first = ''] = listen.split(',').map((address) => address.trim())
  if (first.startsWith('/') || first.startsWith('unix://')) throw new Error(`the Paseo daemon listens on a Unix socket (${first}), session import needs a TCP address`)

  return first
}

export interface LocalCredentialInput {
  home: string
  listen: string
}

export async function localCredentialOf({ home, listen }: LocalCredentialInput): Promise<string | null> {
  const lock = daemonLockSchema.safeParse(parsedOrNull(await readFile(join(home, DAEMON_LOCK_FILE), 'utf8').catch(() => ''))).data
  if (lock === undefined || endpointKeyOf(lock.listen) !== endpointKeyOf(listen)) return null

  const token = (await readFile(join(home, LOCAL_CREDENTIAL_FILE), 'utf8').catch(() => '')).trim()

  return LOCAL_CREDENTIAL.test(token) ? token : null
}

export function paseoHomeOf(env: NodeJS.ProcessEnv): string {
  return env.PASEO_HOME || join(homedir(), '.paseo')
}

function endpointKeyOf(listen: string): string {
  const endpoint = listen.trim().replace(/^tcp:\/\//, '')
  const separator = endpoint.lastIndexOf(':')
  const host = endpoint.slice(0, separator).toLowerCase()
  const port = endpoint.slice(separator + 1)

  return LOOPBACK_HOSTS.has(host) ? `localhost:${port}` : endpoint.toLowerCase()
}

interface AuthFailureTextInput {
  url: string
  home: string
}

function authFailureTextOf({ url, home }: AuthFailureTextInput): string {
  return `the Paseo daemon at ${url} requires a password: the session opener signs in with the daemon's local credential (${join(home, LOCAL_CREDENTIAL_FILE)}) or PASEO_PASSWORD from the daemon environment, and the daemon accepted neither`
}

async function persistedListenOf(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const text = await readFile(join(paseoHomeOf(env), 'config.json'), 'utf8').catch(() => null)
  if (text === null) return undefined

  return persistedConfigSchema.safeParse(parsedOrNull(text)).data?.daemon?.listen
}

function parsedOrNull(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function rejectAfter(ms: number, errorOf: () => Error = () => new Error(`no response within ${ms} ms`)): Promise<never> {
  return new Promise((_, reject) => {
    setTimeout(() => reject(errorOf()), ms).unref()
  })
}
