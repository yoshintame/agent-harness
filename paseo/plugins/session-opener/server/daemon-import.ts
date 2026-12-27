import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { DaemonClient } from '@getpaseo/client/internal/daemon-client'
import { match } from 'ts-pattern'
import { z } from 'zod'

import type { Provider } from '../shared/contracts'

const DEFAULT_PORT = '6767'
const CONNECT_TIMEOUT_MS = 5000
const CODEX_IMPORT_MODE = 'auto-review'
const LOCAL_CREDENTIAL_FILE = 'local-credential'
const DAEMON_LOCK_FILE = 'paseo.pid'
const LOCAL_CREDENTIAL = /^[A-Za-z0-9_-]{43}$/
const WORKSPACE_NOT_ARCHIVED = 'workspace_not_archived'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '0.0.0.0', 'localhost', '[::1]', '[::]'])

const persistedConfigSchema = z.object({ daemon: z.object({ listen: z.string().min(1).optional() }).optional() })
const daemonLockSchema = z.object({ listen: z.string() })

export interface ImportRequest {
  provider: `${Provider}`
  sessionId: string
  cwd: string
  workspaceId: string
  timeoutMs: number
}

export interface ImportedAgent {
  id: string
  title: string | null
  createdAt: string
}

export interface RenameAgentRequest {
  agentId: string
  title: string
}

export interface ArchivedWorkspace {
  projectId: string
  branch: string | null
}

export interface PaseoWorktreeRestore {
  branch: string | null
}

export interface DaemonConnection {
  importSession(request: ImportRequest): Promise<ImportedAgent>
  setCodexImportMode(agentId: string): Promise<void>
  renameAgent(request: RenameAgentRequest): Promise<void>
  restoreWorkspace(workspaceId: string): Promise<void>
  archivedWorkspace(workspaceId: string): Promise<ArchivedWorkspace | null>
  worktreeRestoreOf(workspaceId: string): Promise<PaseoWorktreeRestore | null>
  isWorkspaceArchived(workspaceId: string): Promise<boolean>
}

export class ImportTimeoutError extends Error {
  public constructor(timeoutMs: number) {
    super(`the Paseo daemon did not finish the import within ${Math.round(timeoutMs / 1000)} s`)
    this.name = 'ImportTimeoutError'
  }
}

export class DaemonUnreachableError extends Error {
  public constructor(message: string, options: ErrorOptions) {
    super(message, options)
    this.name = 'DaemonUnreachableError'
  }
}

export async function withDaemonConnection<T>(use: (connection: DaemonConnection & {
  workspaceIdForAgent(agentId: string): Promise<string | null>
}) => Promise<T>): Promise<T> {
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
    if (refused !== null) throw new DaemonUnreachableError(authFailureTextOf({ url, home }), { cause: error })
    throw new DaemonUnreachableError(`Paseo daemon unreachable at ${url}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  })

  try {
    return await use({
      workspaceIdForAgent: async (agentId) => {
        const result = await Promise.race([daemon.fetchAgent(agentId), rejectAfter(CONNECT_TIMEOUT_MS)])
        return result?.agent.workspaceId ?? null
      },
      importSession: (request) => importSessionInto(daemon, request),
      setCodexImportMode: (agentId) => setCodexImportModeOn(daemon, agentId),
      renameAgent: ({ agentId, title }) => daemon.updateAgent(agentId, { name: title }),
      restoreWorkspace: (workspaceId) => daemon.restoreWorkspace(workspaceId),
      archivedWorkspace: async (workspaceId) => {
        const { workspaces } = await daemon.listArchivedWorkspaces({ limit: 1, workspaceId, includeBackground: true })
        const found = workspaces.find((workspace) => workspace.workspaceId === workspaceId)
        return found === undefined ? null : { projectId: found.projectId, branch: found.branch }
      },
      worktreeRestoreOf: async (workspaceId) => {
        const state = await daemon.inspectWorkspaceRecovery(workspaceId)
        return state.kind === 'recoverable' && state.action === 'restore' ? { branch: state.branch } : null
      },
      isWorkspaceArchived: async (workspaceId) => {
        const state = await daemon.inspectWorkspaceRecovery(workspaceId)
        return match(state)
          .with({ kind: 'unavailable', reason: WORKSPACE_NOT_ARCHIVED }, () => false)
          .otherwise(() => true)
      },
    })
  } finally {
    await daemon.close().catch(() => undefined)
  }
}

export async function importSessionInto(daemon: Pick<DaemonClient, 'importAgent' | 'setAgentMode'>, { provider, sessionId, cwd, workspaceId, timeoutMs }: ImportRequest): Promise<ImportedAgent> {
  const agent = await Promise.race([daemon.importAgent({ provider, sessionId, cwd, workspaceId }), rejectAfter(timeoutMs, () => new ImportTimeoutError(timeoutMs))])
  if (provider === 'codex') await setCodexImportModeOn(daemon, agent.id)

  return { id: agent.id, title: agent.title ?? null, createdAt: agent.createdAt }
}

async function setCodexImportModeOn(daemon: Pick<DaemonClient, 'setAgentMode'>, agentId: string): Promise<void> {
  await Promise.race([daemon.setAgentMode(agentId, CODEX_IMPORT_MODE), rejectAfter(CONNECT_TIMEOUT_MS)]).catch((error: unknown) =>
    console.warn(`imported agent ${agentId}, but setting its mode failed: ${error instanceof Error ? error.message : String(error)}; run: paseo agent mode ${agentId} ${CODEX_IMPORT_MODE}`),
  )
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
