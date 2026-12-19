import { existsSync, readFileSync } from 'node:fs'

import { createPaseoApi, type PaseoApi } from '@getpaseo/client@0.21.1'
import { DaemonClient } from '@getpaseo/client@0.21.1/internal/daemon-client'

import { ExitCode, ReviewerExit } from './reviewer-exit.ts'

export const PASEO_SDK_VERSION = '0.21.1'
const DEFAULT_DAEMON_LISTEN = '127.0.0.1:6767'
const CONNECT_TIMEOUT_MS = 5000
const STDIN_BRIEF = '-'
const PROTOCOL_REJECTED_REASON = 'Incompatible protocol version'
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/
const PIN_HINT =
  'update the @getpaseo/client pin in agent-harness to the daemon version (the versioned imports in the review-cycle scripts, PASEO_SDK_VERSION in paseo-session.ts, the dependency in package.json, then bun install for bun.lock) and cut a release'

export type DaemonVersionCheck =
  | { kind: 'ok' }
  | { kind: 'warn'; message: string }
  | { kind: 'setup-error'; message: string }

export interface PaseoConnection {
  api: PaseoApi
  daemon: DaemonClient
}

export interface Caller {
  ownWorkspaceId: string | null
  callerAgentId: string | null
}

interface ReadCallerInput {
  daemon: Pick<DaemonClient, 'fetchAgent'>
  env: Record<string, string | undefined>
}

export async function readCaller({ daemon, env }: ReadCallerInput): Promise<Caller> {
  return {
    ownWorkspaceId: env.PASEO_WORKSPACE_ID?.trim() || null,
    callerAgentId: await resolveCallerAgentId({ daemon, agentId: env.PASEO_AGENT_ID }),
  }
}

interface ResolveCallerAgentIdInput {
  daemon: Pick<DaemonClient, 'fetchAgent'>
  agentId: string | undefined
}

export async function resolveCallerAgentId({ daemon, agentId }: ResolveCallerAgentIdInput): Promise<string | null> {
  const id = agentId?.trim()
  if (!id) return null
  const found = await daemon.fetchAgent(id).catch(() => null)

  return found?.agent.id === id && !found.agent.archivedAt ? id : null
}

export async function withPaseo<T>(clientName: string, use: (session: PaseoConnection) => Promise<T>): Promise<T> {
  const url = `ws://${process.env.PASEO_LISTEN || DEFAULT_DAEMON_LISTEN}/ws`
  const protocolRejected = Promise.withResolvers<never>()
  protocolRejected.promise.catch(() => undefined)
  const rejectProtocol = () => protocolRejected.reject(new ReviewerExit(ExitCode.SetupError, formatProtocolRejected()))
  const daemon = new DaemonClient({
    url,
    clientId: `${clientName}-${process.pid}`,
    clientType: 'cli',
    trace: {
      isEnabled: () => true,
      beginSection: (name, args) => {
        if (name === 'paseo.connection.rejected' && args?.reason === 'incompatible_protocol') rejectProtocol()
      },
      endSection: () => undefined,
    },
  })
  const unsubscribe = daemon.subscribeConnectionStatus((state) => {
    if (state.status === 'disconnected' && state.reason === PROTOCOL_REJECTED_REASON) rejectProtocol()
  })
  await Promise.race([daemon.connect(), protocolRejected.promise, rejectAfter(CONNECT_TIMEOUT_MS)]).catch(async (error: unknown) => {
    unsubscribe()
    await daemon.close().catch(() => undefined)
    if (error instanceof ReviewerExit) throw error
    throw new ReviewerExit(ExitCode.ReviewFailed, `Paseo daemon unreachable at ${url}: ${String(error)}`)
  })
  const api = createPaseoApi(daemon)

  try {
    assertDaemonVersion(daemon.getLastServerInfoMessage()?.version ?? null)

    return await Promise.race([use({ api, daemon }), protocolRejected.promise])
  } finally {
    unsubscribe()
    await api.dispose().catch(() => undefined)
    await daemon.close().catch(() => undefined)
  }
}

function rejectAfter(ms: number): Promise<never> {
  return new Promise((_, reject) => {
    setTimeout(() => reject(new Error(`no response within ${ms} ms`)), ms).unref()
  })
}

function assertDaemonVersion(version: string | null): void {
  const check = checkDaemonVersion({ daemon: version, sdk: PASEO_SDK_VERSION })
  if (check.kind === 'setup-error') throw new ReviewerExit(ExitCode.SetupError, check.message)
  if (check.kind === 'warn') process.stderr.write(`${check.message}\n`)
}

interface CheckDaemonVersionInput {
  daemon: string | null
  sdk: string
}

export function checkDaemonVersion({ daemon, sdk }: CheckDaemonVersionInput): DaemonVersionCheck {
  const daemonParts = parseVersion(daemon)
  const sdkParts = parseVersion(sdk)
  if (daemon === null || daemonParts === null || sdkParts === null) {
    return {
      kind: 'setup-error',
      message: `Paseo daemon version ${daemon ?? 'unknown'} not recognized (SDK ${sdk} in paseo-session.ts): update Paseo or ${PIN_HINT}`,
    }
  }

  const [daemonMajor, daemonMinor] = daemonParts
  const [sdkMajor, sdkMinor] = sdkParts
  if (daemonMajor !== sdkMajor) {
    return { kind: 'setup-error', message: `Paseo daemon major version ${daemon} does not match SDK ${sdk} in paseo-session.ts: ${PIN_HINT}` }
  }
  if (Bun.semver.order(daemon, sdk) < 0) {
    return {
      kind: 'setup-error',
      message: `Paseo daemon ${daemon} is older than SDK ${sdk} in paseo-session.ts: update Paseo to ${sdk} or newer`,
    }
  }
  if (daemonMinor !== sdkMinor) {
    return { kind: 'warn', message: `warning: Paseo daemon ${daemon} is newer than SDK ${sdk} in paseo-session.ts, continuing; ${PIN_HINT}` }
  }

  return { kind: 'ok' }
}

function parseVersion(version: string | null): [number, number] | null {
  const parts = version?.match(SEMVER)

  return parts ? [Number(parts[1]), Number(parts[2])] : null
}

function formatProtocolRejected(): string {
  return `Paseo daemon rejected the protocol of SDK ${PASEO_SDK_VERSION} in paseo-session.ts (incompatible_protocol): ${PIN_HINT}`
}

export async function readBrief(path: string): Promise<string> {
  if (path === STDIN_BRIEF) {
    const text = await Bun.stdin.text()
    if (text.trim() === '') throw new ReviewerExit(ExitCode.BadInput, 'brief on stdin is empty')

    return text
  }

  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  if (text.trim() === '') throw new ReviewerExit(ExitCode.BadInput, `brief file not found or empty: ${path}`)

  return text
}
