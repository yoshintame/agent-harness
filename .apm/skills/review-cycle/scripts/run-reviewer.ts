#!/usr/bin/env bun
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'

import {
  createPaseoApi,
  type PaseoAgentHandle,
  type PaseoAgentRunResult,
  type PaseoApi,
  type PaseoProviderSnapshotResult,
} from '@getpaseo/client@0.21.1'
import { DaemonClient } from '@getpaseo/client@0.21.1/internal/daemon-client'
import { match } from 'ts-pattern@5.9.0'

import { openReviewPool, parseMaxParallel, withReviewSlot } from './review-slot.ts'
import { type AgentPlacement, PlacementTimeUp, withPaseoWorkspace } from './paseo-workspace.ts'
import { ExitCode, ReviewerExit } from './reviewer-exit.ts'

export { ExitCode, ReviewerExit }

export const REVIEW_TIME_UP = 'review time ran out before a reviewer started'

export enum Provider {
  Codex = 'codex',
  Antigravity = 'antigravity',
  Claude = 'claude',
}

export const PROVIDER_ORDER = [
  Provider.Codex,
  Provider.Antigravity,
  Provider.Claude,
] as const satisfies readonly Provider[]

const PASEO_SDK_VERSION = '0.21.1'
const DEFAULT_DAEMON_LISTEN = '127.0.0.1:6767'
const CONNECT_TIMEOUT_MS = 5000
const DEFAULT_TIMEOUT_MIN = 20
const PROVIDER_READY_TIMEOUT_MS = 60_000
const STATUS_PREFIX = 'СТАТУС:'
const READY_STATUS_LINE = 'СТАТУС: готово'
const SYSTEM_ERROR_PREFIX = '[System Error]'
const LIMIT_ERROR = /hit your .*limit|limit reached|usage limit|rate limit|try again at|insufficient (credits|quota|balance)|quota exceeded/i
const AUTH_OR_OVERLOAD_ERROR =
  /not authenticated|unauthori[sz]ed|authentication[ _](failed|error|required)|not logged in|log ?in required|invalid (x-)?api[ -]key|overloaded/i
const TIMELINE_TAIL = 50
const ATTEMPT_REASON_MAX = 300
const MODEL_WINDOW_PREFIX = 'weekly_model_'
const DENIED_TOOLS = ['Edit', 'Write', 'NotebookEdit']
const PERMISSION_DENY_MESSAGE = 'read-only reviewer'
const STDIN_BRIEF = '-'
const PROTOCOL_REJECTED_REASON = 'Incompatible protocol version'
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/
const EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} })
const PIN_HINT =
  'update the @getpaseo/client pin in agent-harness to the daemon version (the versioned imports in run-reviewer.ts, paseo-workspace.ts and start-executor.ts, PASEO_SDK_VERSION in run-reviewer.ts, the dependency in package.json, then bun install for bun.lock) and cut a release'

const DEFAULT_MODELS = {
  [Provider.Codex]: { model: 'gpt-6.2-sol', thinking: 'high' },
  [Provider.Claude]: { model: 'claude-opus-5-5', thinking: 'high' },
} as const satisfies Partial<Record<Provider, { model: string; thinking: string }>>

export interface ReviewerLaunch {
  provider: Provider
  model: string
  thinking: string
  modelOverridden: boolean
  modeId: string
  options: Record<string, unknown>
}

type ProviderStatus = PaseoProviderSnapshotResult['entries'][number]['status']

export interface ProviderEntry {
  provider: string
  enabled: boolean
  status: ProviderStatus
  error?: string
  models?: Array<{ id: string; aliases?: string[] }>
}

export interface UsageWindow {
  id: string
  usedPct?: number | null
  remainingPct?: number | null
  resetsAt?: string | null
}

export interface ProviderUsage {
  providerId: string
  windows: UsageWindow[]
}

export type UnavailableKind = 'disabled' | 'not-ready' | 'no-config' | 'launch-failure' | 'missing-model' | 'quota'

export interface UnavailableReason {
  kind: UnavailableKind
  text: string
}

export interface ProviderAssessment {
  provider: Provider
  launch: ReviewerLaunch | null
  unavailable: UnavailableReason | null
}

export interface ReviewerChoice {
  launch: ReviewerLaunch | null
  attempts: FailedAttempt[]
}

export interface FailedAttempt {
  provider: Provider
  model: string
  reason: string
}

export type ProviderFailureReason = 'limit' | 'provider'

export interface LaunchFailure {
  reason: ProviderFailureReason
  message: string
}

export type RunOutcome =
  | { kind: 'report'; text: string }
  | { kind: 'rejected'; text: string; reason: string }
  | ({ kind: 'provider-failed' } & LaunchFailure)
  | { kind: 'failed'; message: string }

export interface RunError {
  kind: 'error'
  message: string
  providerText: string
  ownText: boolean
}

export type RunSignal = Pick<PaseoAgentRunResult, 'status' | 'error' | 'lastMessage'>

type CliArgs =
  | { dryRun: true; executor: Provider; worktree: string | null }
  | {
      dryRun: false
      executor: Provider
      worktree: string
      brief: string
      title: string | null
      projectId: string | null
      timeoutMin: number
      maxParallel: number
    }

export interface PaseoSession {
  api: {
    providers: Pick<PaseoApi['providers'], 'snapshot' | 'waitForReady' | 'listUsage'>
  }
  daemon: Pick<DaemonClient, 'cancelAgent' | 'archiveAgent' | 'respondToPermissionAndWait' | 'fetchAgentTimeline'>
}

export interface TreeState {
  head: string
  status: string
}

export type ReviewResult = (
  | { kind: 'report'; text: string; launch: ReviewerLaunch; agentId: string }
  | { kind: 'rejected'; text: string; reason: string; launch: ReviewerLaunch; agentId: string }
  | { kind: 'failed'; message: string }
  | { kind: 'no-provider'; message: string }
) & { attempts: FailedAttempt[] }

export type DaemonVersionCheck =
  | { kind: 'ok' }
  | { kind: 'warn'; message: string }
  | { kind: 'setup-error'; message: string }

if (import.meta.main) await main()

async function main(): Promise<void> {
  try {
    process.exit(await run(process.argv.slice(2)))
  } catch (error) {
    if (error instanceof ReviewerExit) {
      process.stderr.write(`${error.message}\n`)
      process.exit(error.code)
    }

    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(ExitCode.ReviewFailed)
  }
}

async function run(argv: string[]): Promise<ExitCode> {
  const args = parseCliArgs(argv)
  if (args.dryRun) return withPaseo((session) => dryRun({ session, executor: args.executor, worktree: args.worktree ?? '' }))

  const prompt = await readBrief(args.brief)
  const before = readCleanTree(args.worktree)
  const timeoutMs = args.timeoutMin * 60_000
  const slotInput = { dir: openReviewPool({ env: process.env, uid: userInfo().uid }), slots: args.maxParallel, timeoutMs }

  return withReviewSlot(slotInput, () =>
    withPaseo(async (session) => {
      const assess = await loadAssessor({ session, executor: args.executor, worktree: args.worktree })
      const deadline = Date.now() + timeoutMs
      const workspaceInput = {
        session,
        worktree: args.worktree,
        projectId: args.projectId,
        ownWorkspaceId: process.env.PASEO_WORKSPACE_ID || null,
        callerAgentId: process.env.PASEO_AGENT_ID || null,
        lockDir: slotInput.dir,
        deadline,
        purpose: 'review',
        timeUpMessage: REVIEW_TIME_UP,
      }
      const result = await withPaseoWorkspace(workspaceInput, (placement) =>
        reviewWithFallback({
          session,
          placement,
          assess,
          executor: args.executor,
          worktree: args.worktree,
          before,
          title: args.title ?? `review ${basename(args.worktree)}`,
          prompt,
          deadline,
        }),
      )

      assertTreeUnchanged({ worktree: args.worktree, before })

      return reportResult({ result, executor: args.executor })
    }),
  )
}

export async function withPaseo<T>(use: (session: { api: PaseoApi; daemon: DaemonClient }) => Promise<T>, clientName = 'run-reviewer'): Promise<T> {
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

interface DryRunInput {
  session: PaseoSession
  executor: Provider
  worktree: string
}

async function dryRun({ session, executor, worktree }: DryRunInput): Promise<ExitCode> {
  const assessments = (await loadAssessor({ session, executor, worktree }))(new Map())
  const { launch } = chooseReviewer({ assessments, executor })
  process.stdout.write(`${formatAssessments(assessments)}\n`)
  process.stdout.write(`chosen: ${launch === null ? 'none' : formatLaunch(launch)}\n`)

  return launch === null ? ExitCode.NoProvider : ExitCode.Ok
}

interface LoadAssessorInput {
  session: PaseoSession
  executor: Provider
  worktree: string
}

async function loadAssessor({
  session,
  executor,
  worktree,
}: LoadAssessorInput): Promise<(launchFailures: Map<Provider, LaunchFailure>) => ProviderAssessment[]> {
  const [entries, usage] = await Promise.all([loadProviderEntries(session.api.providers), session.api.providers.listUsage()])
  const launches = getLaunchConfigs({ worktree, env: process.env })

  return (launchFailures) => assessProviders({ entries, usage: usage.providers, launches, launchFailures })
}

export async function loadProviderEntries(
  providers: PaseoSession['api']['providers'],
): Promise<ProviderEntry[]> {
  const snapshot = await providers.snapshot()
  if (!snapshot.entries.some((entry) => entry.status === 'loading')) return snapshot.entries

  return providers.waitForReady({ timeoutMs: PROVIDER_READY_TIMEOUT_MS }).then(
    (ready) => ready.entries,
    () => snapshot.entries,
  )
}

interface GetLaunchConfigsInput {
  worktree: string
  env: Record<string, string | undefined>
}

export function getLaunchConfigs({ worktree, env }: GetLaunchConfigsInput): Partial<Record<Provider, ReviewerLaunch>> {
  const pick = (provider: Provider.Codex | Provider.Claude) => {
    const model = env[`REVIEW_${provider.toUpperCase()}_MODEL`]

    return {
      model: model || DEFAULT_MODELS[provider].model,
      modelOverridden: Boolean(model),
      thinking: env[`REVIEW_${provider.toUpperCase()}_THINKING`] || DEFAULT_MODELS[provider].thinking,
    }
  }

  return {
    [Provider.Codex]: {
      provider: Provider.Codex,
      ...pick(Provider.Codex),
      modeId: 'auto',
      options: { sandbox_mode: 'read-only', approval_policy: 'never' },
    },
    [Provider.Claude]: {
      provider: Provider.Claude,
      ...pick(Provider.Claude),
      modeId: 'default',
      options: {
        disallowedTools: DENIED_TOOLS,
        extraArgs: {
          'permission-mode': 'dontAsk',
          agent: 'reviewer',
          'strict-mcp-config': null,
          'mcp-config': EMPTY_MCP_CONFIG,
        },
        settings: {
          permissions: { deny: DENIED_TOOLS },
          sandbox: {
            enabled: true,
            failIfUnavailable: true,
            allowUnsandboxedCommands: false,
            filesystem: { denyWrite: [worktree, '~'] },
          },
        },
      },
    },
  }
}

interface AssessProvidersInput {
  entries: ProviderEntry[]
  usage: ProviderUsage[]
  launches: Partial<Record<Provider, ReviewerLaunch>>
  launchFailures: Map<Provider, LaunchFailure>
}

export function assessProviders({ entries, usage, launches, launchFailures }: AssessProvidersInput): ProviderAssessment[] {
  return PROVIDER_ORDER.map((provider) => {
    const launch = launches[provider] ?? null
    const unavailable = getUnavailableReason({
      launch,
      entry: entries.find((candidate) => candidate.provider === provider) ?? null,
      windows: usage.find((candidate) => candidate.providerId === provider)?.windows ?? [],
      launchFailure: launchFailures.get(provider) ?? null,
    })

    return { provider, launch, unavailable }
  })
}

interface ChooseReviewerInput {
  assessments: ProviderAssessment[]
  executor: Provider
}

export function chooseReviewer({ assessments, executor }: ChooseReviewerInput): ReviewerChoice {
  const ordered = [
    ...assessments.filter((assessment) => assessment.provider !== executor),
    ...assessments.filter((assessment) => assessment.provider === executor),
  ]
  const attempts: FailedAttempt[] = []

  for (const { launch, unavailable } of ordered) {
    if (launch !== null && unavailable === null) return { launch, attempts }
    if (launch !== null && unavailable !== null && isAttempt(unavailable.kind)) attempts.push(toAttempt({ launch, reason: unavailable.text }))
  }

  return { launch: null, attempts }
}

function isAttempt(kind: UnavailableKind): boolean {
  return kind === 'launch-failure' || kind === 'missing-model'
}

function toAttempt({ launch, reason }: { launch: ReviewerLaunch; reason: string }): FailedAttempt {
  return { provider: launch.provider, model: launch.model, reason: formatAttemptReason(reason) }
}

export function formatAttempt({ provider, model, reason }: FailedAttempt): string {
  return `${provider}/${model} — ${reason}`
}

export function formatAttempts(attempts: FailedAttempt[]): string {
  return `attempts: ${attempts.map(formatAttempt).join('; ')}`
}

interface GetExhaustedWindowsInput {
  windows: UsageWindow[]
  model: string
}

export function getExhaustedWindows({ windows, model }: GetExhaustedWindowsInput): UsageWindow[] {
  return windows.filter((window) => isWindowForModel({ id: window.id, model })).filter(isWindowExhausted)
}

export function isWindowExhausted({ usedPct, remainingPct }: UsageWindow): boolean {
  if (typeof remainingPct === 'number' && remainingPct <= 0) return true

  return typeof usedPct === 'number' && usedPct >= 100
}

export function isLimitError(message: string): boolean {
  return LIMIT_ERROR.test(message)
}

export function isAuthOrOverloadError(message: string): boolean {
  return AUTH_OR_OVERLOAD_ERROR.test(message)
}

export function classifyRun({ status, error, lastMessage }: RunSignal): RunOutcome | RunError {
  return match(status)
    .with('idle', () => classifyFinishedRun(lastMessage))
    .with('error', () => classifyRunError({ error, lastMessage }))
    .with('timeout', (): RunOutcome => ({ kind: 'failed', message: 'reviewer did not finish in time' }))
    .with('permission', (): RunOutcome => ({ kind: 'failed', message: 'reviewer stopped on a permission request' }))
    .exhaustive()
}

interface ClassifyErrorInput {
  message: string
  providerText: string
  worked: boolean
}

export function classifyError({ message, providerText, worked }: ClassifyErrorInput): RunOutcome {
  if (isLimitError(providerText)) return { kind: 'provider-failed', reason: 'limit', message }
  if (!worked || isAuthOrOverloadError(providerText)) return { kind: 'provider-failed', reason: 'provider', message }

  return { kind: 'failed', message }
}

export function validateReport(text: string): string | null {
  const lines = text.split('\n').map((line) => line.trimEnd())
  const firstLine = lines.find((line) => line.trim() !== '')
  if (firstLine === undefined) return 'empty report'

  const statusLine = lines.find((line) => line.startsWith(STATUS_PREFIX))
  if (statusLine === undefined) return `report has no "${STATUS_PREFIX} …" line: ${firstLine}`

  return statusLine === READY_STATUS_LINE ? null : `reviewer did not confirm completion: ${statusLine}`
}

export function formatAssessments(assessments: ProviderAssessment[]): string {
  return assessments
    .map(({ provider, launch, unavailable }) => `${provider}: ${unavailable?.text ?? `available, ${launch === null ? '' : formatLaunch(launch)}`}`)
    .join('\n')
}

interface GetUnavailableReasonInput {
  launch: ReviewerLaunch | null
  entry: ProviderEntry | null
  windows: UsageWindow[]
  launchFailure: LaunchFailure | null
}

function getUnavailableReason({ launch, entry, windows, launchFailure }: GetUnavailableReasonInput): UnavailableReason | null {
  if (entry === null || !entry.enabled) return { kind: 'disabled', text: 'disabled in Paseo' }
  if (entry.status !== 'ready') {
    return { kind: 'not-ready', text: `not ready in Paseo (${entry.status})${entry.error ? `: ${entry.error}` : ''}` }
  }
  if (launch === null) return { kind: 'no-config', text: 'no read-only reviewer configuration' }
  if (launchFailure !== null) return { kind: 'launch-failure', text: describeLaunchFailure(launchFailure) }

  const missingModel = getMissingModelReason({ launch, entry })
  if (missingModel !== null) return { kind: 'missing-model', text: missingModel }

  const exhausted = getExhaustedWindows({ windows, model: launch.model })
  if (exhausted.length === 0) return null

  return {
    kind: 'quota',
    text: `quota window exhausted: ${exhausted.map((window) => `${window.id} (resets ${window.resetsAt ?? 'unknown'})`).join(', ')}`,
  }
}

function getMissingModelReason({ launch, entry }: { launch: ReviewerLaunch; entry: ProviderEntry }): string | null {
  if (launch.modelOverridden || entry.models === undefined) return null

  const offered = entry.models.flatMap(({ id, aliases }) => [id, ...(aliases ?? [])])
  if (offered.includes(launch.model)) return null

  const listed = entry.models.map(({ id }) => id).join(', ') || 'none'

  return `model ${launch.model} is not in the Paseo list (available: ${listed}), REVIEW_${launch.provider.toUpperCase()}_MODEL is not set`
}

function describeLaunchFailure({ reason, message }: LaunchFailure): string {
  return match(reason)
    .with('limit', () => `hit a limit: ${message}`)
    .with('provider', () => `provider refused: ${message}`)
    .exhaustive()
}

function formatAttemptReason(reason: string): string {
  const line = reason.replace(/\s+/g, ' ').trim()

  return line.length > ATTEMPT_REASON_MAX ? `${line.slice(0, ATTEMPT_REASON_MAX)}…` : line
}

function isWindowForModel({ id, model }: { id: string; model: string }): boolean {
  return id.startsWith(MODEL_WINDOW_PREFIX) ? model.includes(id.slice(MODEL_WINDOW_PREFIX.length)) : true
}

function classifyFinishedRun(lastMessage: string | null): RunOutcome | RunError {
  const text = lastMessage ?? ''
  if (text.startsWith(SYSTEM_ERROR_PREFIX)) return { kind: 'error', message: text, providerText: text, ownText: false }
  if (text.trim() === '') return { kind: 'error', message: 'agent finished without a reply', providerText: '', ownText: false }

  const reason = validateReport(text)

  return reason === null ? { kind: 'report', text } : { kind: 'rejected', text, reason }
}

function classifyRunError({ error, lastMessage }: Pick<RunSignal, 'error' | 'lastMessage'>): RunError {
  const text = lastMessage?.trim() ?? ''
  const systemError = text.startsWith(SYSTEM_ERROR_PREFIX) ? text : ''

  return {
    kind: 'error',
    message: error || text || 'agent failed without an error text',
    providerText: [error ?? '', systemError].join('\n'),
    ownText: text !== '' && systemError === '' && text !== error?.trim(),
  }
}

function classifyThrown(error: unknown): RunError {
  const message = error instanceof Error ? error.message : String(error)

  return { kind: 'error', message, providerText: message, ownText: true }
}

interface SettleRunInput {
  daemon: PaseoSession['daemon']
  agentId: string | null
  outcome: RunOutcome | RunError
}

async function settleRun({ daemon, agentId, outcome }: SettleRunInput): Promise<RunOutcome> {
  if (outcome.kind !== 'error') return outcome

  const worked = agentId !== null && (await hasReviewerWorked({ daemon, agentId, fallback: outcome.ownText }))

  return classifyError({ message: outcome.message, providerText: outcome.providerText, worked })
}

interface HasReviewerWorkedInput {
  daemon: PaseoSession['daemon']
  agentId: string
  fallback: boolean
}

async function hasReviewerWorked({ daemon, agentId, fallback }: HasReviewerWorkedInput): Promise<boolean> {
  const timeline = await daemon.fetchAgentTimeline(agentId, { direction: 'tail', limit: TIMELINE_TAIL }).catch(() => null)
  if (timeline === null || timeline.error) return fallback

  return timeline.entries.some(({ item }) =>
    match(item)
      .with({ type: 'tool_call' }, { type: 'reasoning' }, { type: 'todo' }, () => true)
      .with({ type: 'assistant_message' }, ({ text }) => text.trim() !== '' && !text.startsWith(SYSTEM_ERROR_PREFIX))
      .otherwise(() => false),
  )
}

function formatLaunch({ provider, model, thinking }: ReviewerLaunch): string {
  return `${provider}/${model}, thinking ${thinking}`
}

interface ReviewWithFallbackInput {
  session: PaseoSession
  placement: AgentPlacement
  assess: (launchFailures: Map<Provider, LaunchFailure>) => ProviderAssessment[]
  executor: Provider
  worktree: string
  before: TreeState
  title: string
  prompt: string
  deadline: number
}

export async function reviewWithFallback({
  session,
  placement,
  assess,
  executor,
  worktree,
  before,
  title,
  prompt,
  deadline,
}: ReviewWithFallbackInput): Promise<ReviewResult> {
  const launchFailures = new Map<Provider, LaunchFailure>()

  while (true) {
    const assessments = assess(launchFailures)
    const { launch, attempts } = chooseReviewer({ assessments, executor })
    if (launch === null) {
      return { kind: 'no-provider', message: `no provider available for review:\n${formatAssessments(assessments)}`, attempts }
    }
    if (Date.now() >= deadline) return { kind: 'failed', message: REVIEW_TIME_UP, attempts }

    for (const { provider, unavailable } of assessments) {
      if (unavailable !== null) process.stderr.write(`${provider} skipped: ${unavailable.text}\n`)
    }
    process.stderr.write(`reviewer: ${formatLaunch(launch)}\n`)

    assertTreeUnchanged({ worktree, before })
    const attempt = await runReviewer({ session, placement, launch, title, prompt, deadline }).catch((error: unknown) => {
      if (error instanceof PlacementTimeUp) return null
      throw error
    })
    if (attempt === null) return { kind: 'failed', message: REVIEW_TIME_UP, attempts }
    if (attempt.outcome.kind === 'provider-failed') {
      const failure = { reason: attempt.outcome.reason, message: attempt.outcome.message }
      process.stderr.write(`attempt failed: ${formatAttempt(toAttempt({ launch, reason: describeLaunchFailure(failure) }))}; switching\n`)
      launchFailures.set(launch.provider, failure)
      continue
    }

    const agentId = attempt.agentId ?? ''

    return match(attempt.outcome)
      .with({ kind: 'report' }, ({ text }): ReviewResult => ({ kind: 'report', text, launch, agentId, attempts }))
      .with({ kind: 'rejected' }, ({ text, reason }): ReviewResult => ({ kind: 'rejected', text, reason, launch, agentId, attempts }))
      .with({ kind: 'failed' }, ({ message }): ReviewResult => ({ kind: 'failed', message: `${formatLaunch(launch)}: ${message}`, attempts }))
      .exhaustive()
  }
}

interface RunReviewerInput {
  session: PaseoSession
  placement: AgentPlacement
  launch: ReviewerLaunch
  title: string
  prompt: string
  deadline: number
}

async function runReviewer({
  session: { daemon },
  placement,
  launch,
  title,
  prompt,
  deadline,
}: RunReviewerInput): Promise<{ outcome: RunOutcome; agentId: string | null }> {
  let agent: PaseoAgentHandle | null = null

  try {
    agent = await placement.createAgent({
      config: {
        provider: `${launch.provider}/${launch.model}`,
        modeId: launch.modeId,
        thinkingOptionId: launch.thinking,
        options: launch.options,
      },
      env: { AGENT_HARNESS_CHILD: '1' },
      title,
      prompt,
    })
    process.stderr.write(`agent: ${agent.id}\n`)

    const outcome = classifyRun(await untilAborted(waitDenyingPermissions({ agent, daemon, deadline }), placement.signal))

    return { outcome: await settleRun({ daemon, agentId: agent.id, outcome }), agentId: agent.id }
  } catch (error) {
    if (error instanceof ReviewerExit) {
      if (agent !== null) await daemon.cancelAgent(agent.id).catch(() => undefined)
      throw error
    }
    const agentId = agent?.id ?? null

    return { outcome: await settleRun({ daemon, agentId, outcome: classifyThrown(error) }), agentId }
  } finally {
    if (agent !== null) {
      const id = agent.id
      await agent.archive().catch((error: unknown) => {
        process.stderr.write(`cannot archive agent ${id}: ${String(error)}\n`)
      })
    }
  }
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)

  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

interface WaitDenyingPermissionsInput {
  agent: PaseoAgentHandle
  daemon: PaseoSession['daemon']
  deadline: number
}

async function waitDenyingPermissions({ agent, daemon, deadline }: WaitDenyingPermissionsInput): Promise<PaseoAgentRunResult> {
  const denied = new Set<string>()

  while (true) {
    const remainingMs = deadline - Date.now()
    const result =
      remainingMs > 0
        ? await agent.waitForFinish(remainingMs)
        : { status: 'timeout' as const, final: null, error: null, lastMessage: null }

    if (result.status === 'timeout') {
      await daemon.cancelAgent(agent.id).catch(() => undefined)
      return result
    }
    if (result.status !== 'permission') return result

    const pending = (result.final?.pendingPermissions ?? []).filter((request) => !denied.has(request.id))
    if (pending.length === 0) return result

    for (const request of pending) {
      denied.add(request.id)
      process.stderr.write(`denied permission request: ${request.name}\n`)
      await daemon.respondToPermissionAndWait(agent.id, request.id, {
        behavior: 'deny',
        message: PERMISSION_DENY_MESSAGE,
      })
    }
  }
}

interface ReportResultInput {
  result: ReviewResult
  executor: Provider
}

export function reportResult({ result, executor }: ReportResultInput): ExitCode {
  const writeAttempts = () => {
    if (result.attempts.length > 0) process.stderr.write(`${formatAttempts(result.attempts)}\n`)
  }

  return match(result)
    .with({ kind: 'report' }, ({ text, launch, agentId }) => {
      const path = writeReport(text)
      process.stderr.write(`${launch.provider}/${launch.model} agent ${agentId}\n`)
      writeAttempts()
      process.stderr.write(`${formatSummary({ launch, executor })}\n`)
      process.stdout.write(`${path}\n`)
      return ExitCode.Ok
    })
    .with({ kind: 'rejected' }, ({ text, reason, launch, agentId }) => {
      const path = writeReport(text)
      process.stderr.write(`${launch.provider}/${launch.model} agent ${agentId}\n${reason}; report: ${path}\n`)
      writeAttempts()
      process.stderr.write(`${formatSummary({ launch, executor })}\n`)
      return ExitCode.ReviewFailed
    })
    .with({ kind: 'failed' }, ({ message }) => {
      writeAttempts()
      process.stderr.write(`review failed: ${message}\n`)
      return ExitCode.ReviewFailed
    })
    .with({ kind: 'no-provider' }, ({ message }) => {
      writeAttempts()
      process.stderr.write(`${message}\n`)
      return ExitCode.NoProvider
    })
    .exhaustive()
}

interface FormatSummaryInput {
  launch: ReviewerLaunch
  executor: Provider
}

export function formatSummary({ launch, executor }: FormatSummaryInput): string {
  return `result: reviewer=${launch.provider}/${launch.model} executor=${executor} same_provider=${launch.provider === executor ? 'yes' : 'no'}`
}

function writeReport(text: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'review-')), 'report.md')
  writeFileSync(path, text)

  return path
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
      message: `Paseo daemon version ${daemon ?? 'unknown'} not recognized (SDK ${sdk} in run-reviewer.ts): update Paseo or ${PIN_HINT}`,
    }
  }

  const [daemonMajor, daemonMinor] = daemonParts
  const [sdkMajor, sdkMinor] = sdkParts
  if (daemonMajor !== sdkMajor) {
    return { kind: 'setup-error', message: `Paseo daemon major version ${daemon} does not match SDK ${sdk} in run-reviewer.ts: ${PIN_HINT}` }
  }
  if (Bun.semver.order(daemon, sdk) < 0) {
    return {
      kind: 'setup-error',
      message: `Paseo daemon ${daemon} is older than SDK ${sdk} in run-reviewer.ts: update Paseo to ${sdk} or newer`,
    }
  }
  if (daemonMinor !== sdkMinor) {
    return { kind: 'warn', message: `warning: Paseo daemon ${daemon} is newer than SDK ${sdk} in run-reviewer.ts, continuing; ${PIN_HINT}` }
  }

  return { kind: 'ok' }
}

function parseVersion(version: string | null): [number, number] | null {
  const parts = version?.match(SEMVER)

  return parts ? [Number(parts[1]), Number(parts[2])] : null
}

function formatProtocolRejected(): string {
  return `Paseo daemon rejected the protocol of SDK ${PASEO_SDK_VERSION} in run-reviewer.ts (incompatible_protocol): ${PIN_HINT}`
}

function readCleanTree(worktree: string): TreeState {
  const state = readTree(worktree)
  if (state.status !== '') {
    throw new ReviewerExit(ExitCode.BadInput, `tree not clean, review not started: ${worktree}\n${state.status}`)
  }

  return state
}

interface AssertTreeUnchangedInput {
  worktree: string
  before: TreeState
}

function assertTreeUnchanged({ worktree, before }: AssertTreeUnchangedInput): void {
  const after = readTree(worktree)
  if (after.head === before.head && after.status === '') return

  throw new ReviewerExit(
    ExitCode.TreeChanged,
    [
      `tree changed during review: ${worktree}`,
      `HEAD: ${before.head} -> ${after.head}`,
      'git status --porcelain after review:',
      after.status,
    ].join('\n'),
  )
}

function readTree(worktree: string): TreeState {
  const head = git(['-C', worktree, 'rev-parse', '--verify', 'HEAD'])
  if (head === null) throw new ReviewerExit(ExitCode.BadInput, `not a git repository or no HEAD: ${worktree}`)

  const status = git(['--no-optional-locks', '-C', worktree, 'status', '--porcelain'])
  if (status === null) throw new ReviewerExit(ExitCode.BadInput, `git status failed: ${worktree}`)

  return { head: head.trim(), status: status.trimEnd() }
}

function git(args: string[]): string | null {
  const result = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' })

  return result.exitCode === 0 ? result.stdout.toString() : null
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

function parseCliArgs(argv: string[]): CliArgs {
  const { values } = (() => {
    try {
      return parseArgs({
        args: argv,
        options: {
          worktree: { type: 'string' },
          brief: { type: 'string' },
          executor: { type: 'string' },
          title: { type: 'string' },
          project: { type: 'string' },
          'timeout-min': { type: 'string' },
          'dry-run': { type: 'boolean' },
        },
        strict: true,
        allowPositionals: false,
      })
    } catch (error) {
      throw new ReviewerExit(ExitCode.BadInput, `${error instanceof Error ? error.message : String(error)}\n${getUsageText()}`)
    }
  })()

  const executor = Object.values(Provider).find((provider) => provider === values.executor)
  if (executor === undefined) throw new ReviewerExit(ExitCode.BadInput, `unknown --executor: ${values.executor ?? ''}\n${getUsageText()}`)

  const timeoutMin = values['timeout-min'] === undefined ? DEFAULT_TIMEOUT_MIN : Number(values['timeout-min'])
  if (!Number.isFinite(timeoutMin) || timeoutMin <= 0) {
    throw new ReviewerExit(ExitCode.BadInput, `--timeout-min must be a positive number: ${values['timeout-min']}`)
  }

  const worktree = values.worktree ?? null
  if (worktree !== null && !isAbsolute(worktree)) throw new ReviewerExit(ExitCode.BadInput, `--worktree must be an absolute path: ${worktree}`)
  if (values['dry-run'] === true) return { dryRun: true, executor, worktree }
  if (worktree === null) throw new ReviewerExit(ExitCode.BadInput, `missing --worktree\n${getUsageText()}`)
  if (values.brief === undefined) throw new ReviewerExit(ExitCode.BadInput, `missing --brief\n${getUsageText()}`)

  return {
    dryRun: false,
    executor,
    worktree,
    brief: values.brief,
    title: values.title ?? null,
    projectId: values.project ?? null,
    timeoutMin,
    maxParallel: parseMaxParallel(process.env.REVIEW_MAX_PARALLEL),
  }
}

function getUsageText(): string {
  return [
    'usage: run-reviewer.ts --worktree <abs> --brief <file|-> --executor <claude|codex|antigravity> [--title <s>] [--project <paseo-project-id>] [--timeout-min <n>]',
    '       run-reviewer.ts --dry-run --executor <provider> [--worktree <abs>]',
    'env: REVIEW_<PROVIDER>_MODEL, REVIEW_<PROVIDER>_THINKING (PROVIDER = CODEX | CLAUDE), REVIEW_MAX_PARALLEL (default 3)',
  ].join('\n')
}
