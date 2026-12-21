#!/usr/bin/env bun
import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'

import { createPaseoApi, type PaseoApi, type PaseoWorkspace, type PaseoWorkspaceAgentCreateOptions } from '@getpaseo/client@0.21.1'
import { DaemonClient } from '@getpaseo/client@0.21.1/internal/daemon-client'

export const SDK_VERSION = '0.21.1'
export const DEFAULT_MODEL = 'claude-opus-5-5'
const DEFAULT_LISTEN = '127.0.0.1:6767'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
const CONNECT_TIMEOUT_MS = 5000
const PROVIDER_READY_TIMEOUT_MS = 60_000
const SNAPSHOT_ROOT = process.platform === 'darwin' ? '/tmp' : tmpdir()
const PAGE_LIMIT = 200
const DENIED_TOOLS = ['Edit', 'Write', 'NotebookEdit', 'Agent', 'Task']
const LIVE_STATUSES = new Set(['initializing', 'idle', 'running'])

export enum Exit {
  Launched = 0,
  Failed = 1,
  Usage = 2,
  Refused = 3,
}

export class Refusal extends Error {}

export interface LaunchInput {
  repo: string
  serverId: string
  parentId: string
  workspaceId: string | null
  model: string | null
  sha: string | null
  target: string
  brief: string
}

export interface LaunchSession {
  serverId: string | null
  version: string | null
  api: {
    workspaces: Pick<PaseoApi['workspaces'], 'list' | 'ref'>
    agents: Pick<PaseoApi['agents'], 'ref'>
    providers: Pick<PaseoApi['providers'], 'snapshot' | 'waitForReady'>
  }
}

if (import.meta.main) await main()

async function main(): Promise<void> {
  const input = parseInput(process.argv.slice(2), await Bun.stdin.text())
  try {
    const url = daemonUrl(process.env.PASEO_LISTEN)
    const result = await withDaemon(url, (session) => launchAuditor(session, input))
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exit(Exit.Launched)
  } catch (error) {
    const refused = error instanceof Refusal
    process.stderr.write(`launch-auditor: ${refused ? 'not launched, nothing sent' : 'launch failed'}: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(refused ? Exit.Refused : Exit.Failed)
  }
}

export async function launchAuditor(session: LaunchSession, input: LaunchInput) {
  checkTarget(input.target, input.sha)
  if (session.serverId !== input.serverId) throw new Refusal(`daemon serverId ${session.serverId ?? 'unknown'} is not the expected ${input.serverId}`)
  checkVersion(session.version)
  const model = await confirmModel(session.api.providers, input.model)
  await confirmParent(session.api.agents, input.parentId)
  const workspace = await pickWorkspace(session.api.workspaces, input.repo, input.workspaceId)
  const agent = await session.api.workspaces.ref(workspace).agents.create(createOptions({ ...input, model }))
  return { agentId: agent.id, serverId: input.serverId, workspaceId: workspace.id, model, parentId: input.parentId, sha: input.sha, target: input.target }
}

export function createOptions({ repo, model, parentId, sha, target, brief }: LaunchInput & { model: string }): PaseoWorkspaceAgentCreateOptions {
  return {
    config: {
      provider: `claude/${model}`,
      modeId: 'default',
      thinkingOptionId: 'high',
      options: {
        disallowedTools: DENIED_TOOLS,
        extraArgs: {
          'permission-mode': 'dontAsk',
          agent: 'general-purpose',
          'strict-mcp-config': null,
          'mcp-config': JSON.stringify({ mcpServers: {} }),
        },
        settings: {
          permissions: { allow: ['Read(//tmp/**)', 'Read(//private/tmp/**)'], deny: DENIED_TOOLS },
          sandbox: {
            enabled: true,
            failIfUnavailable: true,
            allowUnsandboxedCommands: false,
            filesystem: { denyWrite: [repo, '~'] },
          },
        },
      },
    },
    env: { AGENT_HARNESS_CHILD: '1' },
    parent: parentId,
    background: true,
    title: `doc-lint ${sha === null ? basename(target) : sha.slice(0, 7)}`,
    prompt: brief,
  }
}

export function daemonUrl(listen: string | undefined): string {
  const address = listen || DEFAULT_LISTEN
  const host = address.replace(/:\d+$/, '')
  if (!LOOPBACK_HOSTS.has(host)) throw new Refusal(`PASEO_LISTEN ${address} is not a local loopback address`)
  return `ws://${address}/ws`
}

function checkVersion(version: string | null): void {
  const [major, minor, patch] = (version ?? '').split(/[.+-]/).map(Number)
  const [sdkMajor, sdkMinor, sdkPatch] = SDK_VERSION.split('.').map(Number)
  const compatible = major === sdkMajor && (minor > sdkMinor || (minor === sdkMinor && patch >= sdkPatch))
  if (!compatible) throw new Refusal(`Paseo daemon ${version ?? 'unknown'} does not match SDK ${SDK_VERSION}`)
}

function checkTarget(target: string, sha: string | null): void {
  if (!existsSync(target)) throw new Refusal(`target ${target} does not exist`)
  const name = basename(target)
  const snapshot = name.startsWith('doc-lint-') && realpathSync(dirname(target)) === realpathSync(SNAPSHOT_ROOT)
  if (snapshot && (sha === null || !name.startsWith(`doc-lint-${sha.slice(0, 12)}-`))) throw new Refusal(`snapshot ${target} needs the --sha it was taken at`)
}

async function confirmModel(providers: LaunchSession['api']['providers'], requested: string | null): Promise<string> {
  const claude = <T extends { provider: string }>(entries: T[]) => entries.find(({ provider }) => provider === 'claude')
  let entry = claude((await providers.snapshot()).entries)
  if (entry === undefined || entry.status === 'loading') {
    const ready = await providers.waitForReady({ timeoutMs: PROVIDER_READY_TIMEOUT_MS }).catch(() => providers.snapshot())
    entry = claude(ready.entries)
  }
  if (entry === undefined || !entry.enabled || entry.status !== 'ready') throw new Refusal('Paseo provider claude is not ready')
  const model = requested ?? DEFAULT_MODEL
  const offered = (entry.models ?? []).flatMap(({ id, aliases }) => [id, ...(aliases ?? [])])
  if (!/opus/i.test(model) || !offered.includes(model)) {
    throw new Refusal(`model ${model} is not a Claude Opus model in the Paseo catalog (Opus offered: ${offered.filter((id) => /opus/i.test(id)).join(', ') || 'none'})`)
  }
  return model
}

async function confirmParent(agents: LaunchSession['api']['agents'], parentId: string): Promise<void> {
  const found = await agents.ref(parentId).refresh().catch(() => null)
  const agent = found?.agent
  if (!agent || agent.archivedAt || !LIVE_STATUSES.has(agent.status)) throw new Refusal(`parent agent ${parentId} is not a live Paseo agent`)
}

async function pickWorkspace(workspaces: LaunchSession['api']['workspaces'], repo: string, requested: string | null): Promise<PaseoWorkspace> {
  const target = canonical(repo)
  const matches: PaseoWorkspace[] = []
  let cursor: string | undefined
  do {
    const page = await workspaces.list({ includeBackground: true, page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) } })
    matches.push(...page.entries.filter((workspace) => !workspace.archivingAt && canonical(workspace.workspaceDirectory) === target))
    cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined
  } while (cursor !== undefined)
  const listed = matches.map(({ id, projectId }) => `${id} (project ${projectId})`).join(', ')
  if (requested !== null) {
    const chosen = matches.find(({ id }) => id === requested)
    if (chosen === undefined) throw new Refusal(`workspace ${requested} is not on ${target} (matching: ${listed || 'none'})`)
    return chosen
  }
  if (matches.length === 0) throw new Refusal(`no Paseo workspace on ${target}; none created`)
  if (matches.length > 1) throw new Refusal(`several Paseo workspaces on ${target}: ${listed}; pass --workspace`)
  return matches[0]
}

function canonical(path: string | null | undefined): string | null {
  if (!path) return null
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

async function withDaemon<T>(url: string, use: (session: LaunchSession) => Promise<T>): Promise<T> {
  const daemon = new DaemonClient({ url, clientId: `doc-lint-${process.pid}`, clientType: 'cli' })
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no response within ${CONNECT_TIMEOUT_MS} ms`)), CONNECT_TIMEOUT_MS).unref())
  await Promise.race([daemon.connect(), timeout]).catch(async (error: unknown) => {
    await daemon.close().catch(() => undefined)
    throw new Refusal(`Paseo daemon unreachable at ${url}: ${String(error)}`)
  })
  const api = createPaseoApi(daemon)
  try {
    const info = daemon.getLastServerInfoMessage()
    return await use({ serverId: info?.serverId ?? null, version: info?.version ?? null, api })
  } finally {
    await api.dispose().catch(() => undefined)
    await daemon.close().catch(() => undefined)
  }
}

function parseInput(argv: string[], brief: string): LaunchInput {
  const usage = (message: string): never => {
    process.stderr.write(`launch-auditor: ${message}\nusage: launch-auditor.ts --repo <abs> --server-id <id> --parent <agent-id> --target <abs snapshot|file|dir> [--sha <sha>] [--workspace <id>] [--model <id>] < brief\n`)
    process.exit(Exit.Usage)
  }
  const { values } = (() => {
    try {
      return parseArgs({
        args: argv,
        options: Object.fromEntries(['repo', 'server-id', 'parent', 'sha', 'target', 'workspace', 'model'].map((name) => [name, { type: 'string' as const }])),
        strict: true,
      })
    } catch (error) {
      return usage(error instanceof Error ? error.message : String(error))
    }
  })()
  const required = (name: string): string => (typeof values[name] === 'string' && values[name] !== '' ? (values[name] as string) : usage(`missing --${name}`))
  if (brief.trim() === '') usage('brief on stdin is empty')
  const optional = (name: string) => (typeof values[name] === 'string' ? (values[name] as string) : null)
  return {
    repo: required('repo'),
    serverId: required('server-id'),
    parentId: required('parent'),
    sha: optional('sha'),
    target: isAbsolute(required('target')) ? required('target') : usage('--target must be an absolute path'),
    workspaceId: optional('workspace'),
    model: optional('model'),
    brief,
  }
}
