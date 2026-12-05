#!/usr/bin/env bun
import { dlopen, FFIType } from 'bun:ffi'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'

import {
  createPaseoApi,
  type PaseoAgentHandle,
  type PaseoAgentRunResult,
  type PaseoApi,
  type PaseoProviderSnapshotResult,
} from '@getpaseo/client@0.19.1'
import { DaemonClient } from '@getpaseo/client@0.19.1/internal/daemon-client'
import { match } from 'ts-pattern@5.9.0'

export enum Provider {
  Codex = 'codex',
  Antigravity = 'antigravity',
  Claude = 'claude',
}

export enum ExitCode {
  Ok = 0,
  ReviewFailed = 1,
  BadInput = 2,
  TreeChanged = 3,
  NoProvider = 4,
  SetupError = 5,
}

export const PROVIDER_ORDER = [
  Provider.Codex,
  Provider.Antigravity,
  Provider.Claude,
] as const satisfies readonly Provider[]

const PASEO_SDK_VERSION = '0.19.1'
const DEFAULT_DAEMON_LISTEN = '127.0.0.1:6767'
const CONNECT_TIMEOUT_MS = 5000
const DEFAULT_TIMEOUT_MIN = 20
const PROVIDER_READY_TIMEOUT_MS = 60_000
const STATUS_PREFIX = 'СТАТУС:'
const READY_STATUS_LINE = 'СТАТУС: готово'
const SYSTEM_ERROR_PREFIX = '[System Error]'
const LIMIT_ERROR = /hit your .*limit|limit reached|usage limit|rate limit|try again at/i
const PROVIDER_ERROR =
  /\bmodel\b.*\b(not supported|not found|does not exist|unknown|unavailable|not available|invalid)\b|\b(unsupported|unknown|invalid) model\b|not authenticated|unauthori[sz]ed|authentication|not logged in|log ?in required|api key|\b40[13]\b|forbidden|billing|insufficient (credits|quota|balance)|quota|overloaded|\b529\b/i
const TIMELINE_TAIL = 50
const ATTEMPT_REASON_MAX = 300
const MODEL_WINDOW_PREFIX = 'weekly_model_'
const DENIED_TOOLS = ['Edit', 'Write', 'NotebookEdit']
const PERMISSION_DENY_MESSAGE = 'read-only reviewer'
const STDIN_BRIEF = '-'
const PROTOCOL_REJECTED_REASON = 'Incompatible protocol version'
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/
const REVIEW_POOL = 'review'
const DEFAULT_MAX_PARALLEL = 3
const SLOT_POLL_MS = 2000
const LOCK_EX_NB = 2 | 4
const EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} })
const PIN_HINT = 'обнови пин @getpaseo/client (импорты и PASEO_SDK_VERSION) в run-reviewer.ts в agent-harness до версии демона и выпусти релиз'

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

export interface ProviderAssessment {
  provider: Provider
  launch: ReviewerLaunch | null
  unavailableReason: string | null
  attempt: FailedAttempt | null
}

export interface FailedAttempt {
  provider: Provider
  model: string
  reason: string
}

export type RunOutcome =
  | { kind: 'report'; text: string }
  | { kind: 'rejected'; text: string; reason: string }
  | { kind: 'limit'; message: string }
  | { kind: 'provider-failed'; message: string }
  | { kind: 'failed'; message: string }

export interface LaunchFailure {
  kind: 'limit' | 'provider-failed'
  message: string
}

export interface RunSignal extends Pick<PaseoAgentRunResult, 'status' | 'error' | 'lastMessage'> {
  worked: boolean
}

type CliArgs =
  | { dryRun: true; executor: Provider; worktree: string | null }
  | {
      dryRun: false
      executor: Provider
      worktree: string
      brief: string
      title: string | null
      timeoutMin: number
      maxParallel: number
    }

export interface PaseoSession {
  api: {
    agents: Pick<PaseoApi['agents'], 'create'>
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

let libc: ReturnType<typeof openLibc> | null = null

export interface ReviewSlot {
  release: () => void
}

export class ReviewerExit extends Error {
  public constructor(
    public readonly code: ExitCode,
    message: string,
  ) {
    super(message)
  }
}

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
  const slotInput = { dir: getSlotDir(process.env), slots: args.maxParallel, timeoutMs }

  return withReviewSlot(slotInput, () =>
    withPaseo(async (session) => {
      const result = await reviewWithFallback({
        session,
        assess: await loadAssessor({ session, executor: args.executor, worktree: args.worktree }),
        executor: args.executor,
        worktree: args.worktree,
        before,
        title: args.title ?? `ревью ${basename(args.worktree)}`,
        prompt,
        timeoutMs,
      })

      assertTreeUnchanged({ worktree: args.worktree, before })

      return reportResult({ result, executor: args.executor })
    }),
  )
}

export function getSlotDir(env: Record<string, string | undefined>): string {
  return join(env.HEAVY_DIR || join(tmpdir(), 'heavy'), REVIEW_POOL)
}

interface AcquireSlotInput {
  dir: string
  slots: number
  timeoutMs: number
  pollMs?: number
}

export async function withReviewSlot<T>(input: AcquireSlotInput, use: () => Promise<T>): Promise<T> {
  const slot = await acquireSlot(input)

  try {
    return await use()
  } finally {
    slot.release()
  }
}

export async function acquireSlot({ dir, slots, timeoutMs, pollMs = SLOT_POLL_MS }: AcquireSlotInput): Promise<ReviewSlot> {
  mkdirSync(dir, { recursive: true })
  const deadline = Date.now() + timeoutMs
  let announced = false

  while (true) {
    const slot = tryLockSlot({ dir, slots })
    if (slot !== null) return slot

    if (Date.now() >= deadline) {
      throw new ReviewerExit(ExitCode.ReviewFailed, `не дождался слота ревью за ${formatMinutes(timeoutMs)}: заняты все ${slots} (${dir})`)
    }
    if (!announced) {
      process.stderr.write(`заняты все слоты ревью (${slots}, REVIEW_MAX_PARALLEL), жду свободный до ${formatMinutes(timeoutMs)}\n`)
      announced = true
    }
    await Bun.sleep(Math.min(pollMs, Math.max(deadline - Date.now(), 0)))
  }
}

function tryLockSlot({ dir, slots }: { dir: string; slots: number }): ReviewSlot | null {
  const { flock } = loadLibc().symbols

  for (let index = 0; index < slots; index++) {
    const fd = openSync(join(dir, `slot-${index}`), 'a')
    if (flock(fd, LOCK_EX_NB) === 0) return { release: () => closeSync(fd) }
    closeSync(fd)
  }

  return null
}

function loadLibc(): ReturnType<typeof openLibc> {
  return (libc ??= openLibc())
}

function openLibc() {
  return dlopen(process.platform === 'darwin' ? 'libc.dylib' : 'libc.so.6', {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  })
}

function formatMinutes(ms: number): string {
  return `${Number((ms / 60_000).toFixed(2))} мин`
}

async function withPaseo<T>(use: (session: PaseoSession) => Promise<T>): Promise<T> {
  const url = `ws://${process.env.PASEO_LISTEN || DEFAULT_DAEMON_LISTEN}/ws`
  const protocolRejected = Promise.withResolvers<never>()
  protocolRejected.promise.catch(() => undefined)
  const rejectProtocol = () => protocolRejected.reject(new ReviewerExit(ExitCode.SetupError, formatProtocolRejected()))
  const daemon = new DaemonClient({
    url,
    clientId: `run-reviewer-${process.pid}`,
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
    throw new ReviewerExit(ExitCode.ReviewFailed, `демон Paseo недоступен на ${url}: ${String(error)}`)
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
    setTimeout(() => reject(new Error(`нет ответа за ${ms} мс`)), ms).unref()
  })
}

interface DryRunInput {
  session: PaseoSession
  executor: Provider
  worktree: string
}

async function dryRun({ session, executor, worktree }: DryRunInput): Promise<ExitCode> {
  const assessments = (await loadAssessor({ session, executor, worktree }))(new Map())
  const chosen = pickReviewer({ assessments, executor })
  process.stdout.write(`${formatAssessments(assessments)}\n`)
  process.stdout.write(`выбран: ${chosen === null ? 'нет' : formatLaunch(chosen)}\n`)

  return chosen === null ? ExitCode.NoProvider : ExitCode.Ok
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
    const entry = entries.find((candidate) => candidate.provider === provider) ?? null
    const launchFailure = launchFailures.get(provider) ?? null
    const unavailableReason = getUnavailableReason({
      launch,
      entry,
      windows: usage.find((candidate) => candidate.providerId === provider)?.windows ?? [],
      launchFailure,
    })
    const attemptReason = launchFailure?.message ?? (launch === null || entry === null ? null : getMissingModelReason({ launch, entry }))
    const attempt =
      unavailableReason !== null && launch !== null && attemptReason !== null
        ? { provider, model: launch.model, reason: formatAttemptReason(attemptReason) }
        : null

    return { provider, launch, unavailableReason, attempt }
  })
}

interface PickReviewerInput {
  assessments: ProviderAssessment[]
  executor: Provider
}

export function pickReviewer({ assessments, executor }: PickReviewerInput): ReviewerLaunch | null {
  return orderForExecutor({ assessments, executor }).find((assessment) => assessment.unavailableReason === null)?.launch ?? null
}

export function collectAttempts({ assessments, executor }: PickReviewerInput): FailedAttempt[] {
  const ordered = orderForExecutor({ assessments, executor })
  const chosenIndex = ordered.findIndex((assessment) => assessment.unavailableReason === null)

  return ordered
    .slice(0, chosenIndex === -1 ? ordered.length : chosenIndex)
    .flatMap(({ attempt }) => (attempt === null ? [] : [attempt]))
}

export function formatAttempts(attempts: FailedAttempt[]): string {
  return `попытки: ${attempts.map(({ provider, model, reason }) => `${provider}/${model} — ${reason}`).join('; ')}`
}

function orderForExecutor({ assessments, executor }: PickReviewerInput): ProviderAssessment[] {
  return [
    ...assessments.filter((assessment) => assessment.provider !== executor),
    ...assessments.filter((assessment) => assessment.provider === executor),
  ]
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

export function isProviderError(message: string): boolean {
  return PROVIDER_ERROR.test(message)
}

export function classifyRun({ status, error, lastMessage, worked }: RunSignal): RunOutcome {
  return match(status)
    .with('idle', () => classifyFinishedRun({ lastMessage, worked }))
    .with('error', () => classifyRunError({ error, lastMessage, worked }))
    .with('timeout', (): RunOutcome => ({ kind: 'failed', message: 'ревьюер не закончил за отведённое время' }))
    .with('permission', (): RunOutcome => ({ kind: 'failed', message: 'ревьюер остановился на запросе разрешения' }))
    .exhaustive()
}

export function validateReport(text: string): string | null {
  const lines = text.split('\n').map((line) => line.trimEnd())
  const firstLine = lines.find((line) => line.trim() !== '')
  if (firstLine === undefined) return 'пустой отчёт'

  const statusLine = lines.find((line) => line.startsWith(STATUS_PREFIX))
  if (statusLine === undefined) return `в отчёте нет строки «${STATUS_PREFIX} …»: ${firstLine}`

  return statusLine === READY_STATUS_LINE ? null : `ревьюер не подтвердил готовность: ${statusLine}`
}

export function formatAssessments(assessments: ProviderAssessment[]): string {
  return assessments
    .map(({ provider, launch, unavailableReason }) =>
      `${provider}: ${unavailableReason ?? `доступен, ${launch === null ? '' : formatLaunch(launch)}`}`,
    )
    .join('\n')
}

interface GetUnavailableReasonInput {
  launch: ReviewerLaunch | null
  entry: ProviderEntry | null
  windows: UsageWindow[]
  launchFailure: LaunchFailure | null
}

function getUnavailableReason({ launch, entry, windows, launchFailure }: GetUnavailableReasonInput): string | null {
  if (entry === null || !entry.enabled) return 'выключен в Paseo'
  if (entry.status !== 'ready') return `не готов в Paseo (${entry.status})${entry.error ? `: ${entry.error}` : ''}`
  if (launch === null) return 'нет конфигурации ревьюера только для чтения'
  if (launchFailure !== null) return formatLaunchFailure(launchFailure)

  const missingModel = getMissingModelReason({ launch, entry })
  if (missingModel !== null) return missingModel

  const exhausted = getExhaustedWindows({ windows, model: launch.model })

  return exhausted.length === 0
    ? null
    : `исчерпано окно квоты ${exhausted.map((window) => `${window.id} (сброс ${window.resetsAt ?? 'неизвестно'})`).join(', ')}`
}

function getMissingModelReason({ launch, entry }: { launch: ReviewerLaunch; entry: ProviderEntry }): string | null {
  if (launch.modelOverridden || entry.models === undefined) return null

  const offered = entry.models.flatMap(({ id, aliases }) => [id, ...(aliases ?? [])])
  if (offered.includes(launch.model)) return null

  const listed = entry.models.map(({ id }) => id).join(', ') || 'пусто'

  return `модели ${launch.model} нет в списке Paseo (есть: ${listed}), REVIEW_${launch.provider.toUpperCase()}_MODEL не задан`
}

function formatAttemptReason(reason: string): string {
  const line = reason.replace(/\s+/g, ' ').trim()

  return line.length > ATTEMPT_REASON_MAX ? `${line.slice(0, ATTEMPT_REASON_MAX)}…` : line
}

function isWindowForModel({ id, model }: { id: string; model: string }): boolean {
  return id.startsWith(MODEL_WINDOW_PREFIX) ? model.includes(id.slice(MODEL_WINDOW_PREFIX.length)) : true
}

function classifyFinishedRun({ lastMessage, worked }: Pick<RunSignal, 'lastMessage' | 'worked'>): RunOutcome {
  const text = lastMessage ?? ''
  if (text.startsWith(SYSTEM_ERROR_PREFIX)) return classifyError({ message: text, worked })
  if (text.trim() === '' && !worked) return { kind: 'provider-failed', message: 'агент завершился без ответа' }

  const reason = validateReport(text)

  return reason === null ? { kind: 'report', text } : { kind: 'rejected', text, reason }
}

function classifyRunError({ error, lastMessage, worked }: Pick<RunSignal, 'error' | 'lastMessage' | 'worked'>): RunOutcome {
  return classifyError({ message: error || lastMessage?.trim() || 'агент завершился с ошибкой без текста', worked })
}

function classifyError({ message, worked }: { message: string; worked: boolean }): RunOutcome {
  if (isLimitError(message)) return { kind: 'limit', message }

  return isProviderError(message) || !worked ? { kind: 'provider-failed', message } : { kind: 'failed', message }
}

function needsWorkCheck({ status, lastMessage }: Pick<PaseoAgentRunResult, 'status' | 'lastMessage'>): boolean {
  const text = lastMessage ?? ''

  return status === 'error' || (status === 'idle' && (text.startsWith(SYSTEM_ERROR_PREFIX) || text.trim() === ''))
}

interface HasReviewerWorkedInput {
  daemon: PaseoSession['daemon']
  agentId: string
  result: Pick<PaseoAgentRunResult, 'error' | 'lastMessage'>
}

async function hasReviewerWorked({ daemon, agentId, result }: HasReviewerWorkedInput): Promise<boolean> {
  const timeline = await daemon.fetchAgentTimeline(agentId, { direction: 'tail', limit: TIMELINE_TAIL }).catch(() => null)
  if (timeline === null || timeline.error) return hasOwnText(result)

  return timeline.entries.some(({ item }) =>
    match(item)
      .with({ type: 'tool_call' }, { type: 'reasoning' }, { type: 'todo' }, () => true)
      .with({ type: 'assistant_message' }, ({ text }) => text.trim() !== '' && !text.startsWith(SYSTEM_ERROR_PREFIX))
      .otherwise(() => false),
  )
}

function hasOwnText({ error, lastMessage }: Pick<PaseoAgentRunResult, 'error' | 'lastMessage'>): boolean {
  const text = lastMessage?.trim() ?? ''

  return text !== '' && !text.startsWith(SYSTEM_ERROR_PREFIX) && text !== error?.trim()
}

function formatLaunchFailure({ kind, message }: LaunchFailure): string {
  return match(kind)
    .with('limit', () => `упёрся в лимит: ${message}`)
    .with('provider-failed', () => `отказ провайдера: ${message}`)
    .exhaustive()
}

function formatLaunch({ provider, model, thinking }: ReviewerLaunch): string {
  return `${provider}/${model}, thinking ${thinking}`
}

interface ReviewWithFallbackInput {
  session: PaseoSession
  assess: (launchFailures: Map<Provider, LaunchFailure>) => ProviderAssessment[]
  executor: Provider
  worktree: string
  before: TreeState
  title: string
  prompt: string
  timeoutMs: number
}

export async function reviewWithFallback({
  session,
  assess,
  executor,
  worktree,
  before,
  title,
  prompt,
  timeoutMs,
}: ReviewWithFallbackInput): Promise<ReviewResult> {
  const launchFailures = new Map<Provider, LaunchFailure>()
  const deadline = Date.now() + timeoutMs

  while (true) {
    const assessments = assess(launchFailures)
    const launch = pickReviewer({ assessments, executor })
    const attempts = collectAttempts({ assessments, executor })
    if (launch === null) {
      return { kind: 'no-provider', message: `нет доступного провайдера для ревью:\n${formatAssessments(assessments)}`, attempts }
    }

    for (const { provider, unavailableReason } of assessments) {
      if (unavailableReason !== null) process.stderr.write(`${provider} пропущен: ${unavailableReason}\n`)
    }
    process.stderr.write(`ревьюер: ${formatLaunch(launch)}\n`)

    assertTreeUnchanged({ worktree, before })
    const attempt = await runReviewer({ session, launch, worktree, title, prompt, deadline })
    if (attempt.outcome.kind === 'limit' || attempt.outcome.kind === 'provider-failed') {
      const failure = { kind: attempt.outcome.kind, message: attempt.outcome.message }
      process.stderr.write(
        `попытка не удалась: ${launch.provider}/${launch.model} — ${formatAttemptReason(formatLaunchFailure(failure))}; переключаюсь\n`,
      )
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
  launch: ReviewerLaunch
  worktree: string
  title: string
  prompt: string
  deadline: number
}

async function runReviewer({
  session: { api, daemon },
  launch,
  worktree,
  title,
  prompt,
  deadline,
}: RunReviewerInput): Promise<{ outcome: RunOutcome; agentId: string | null }> {
  let agent: PaseoAgentHandle | null = null
  const stop = () => {
    if (agent === null) process.exit(ExitCode.ReviewFailed)
    const id = agent.id
    void daemon
      .cancelAgent(id)
      .catch(() => undefined)
      .then(() => daemon.archiveAgent(id))
      .finally(() => process.exit(ExitCode.ReviewFailed))
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)

  try {
    agent = await api.agents.create({
      config: {
        provider: `${launch.provider}/${launch.model}`,
        modeId: launch.modeId,
        thinkingOptionId: launch.thinking,
        options: launch.options,
      },
      cwd: worktree,
      title,
      prompt,
    })
    process.stderr.write(`agent: ${agent.id}\n`)

    const result = await waitDenyingPermissions({ agent, daemon, deadline })
    const worked = needsWorkCheck(result) ? await hasReviewerWorked({ daemon, agentId: agent.id, result }) : true

    return { outcome: classifyRun({ ...result, worked }), agentId: agent.id }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)

    return { outcome: classifyError({ message, worked: agent !== null }), agentId: agent?.id ?? null }
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    if (agent !== null) {
      const id = agent.id
      await agent.archive().catch((error: unknown) => {
        process.stderr.write(`не удалось архивировать агента ${id}: ${String(error)}\n`)
      })
    }
  }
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
      process.stderr.write(`отклонён запрос разрешения: ${request.name}\n`)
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
      process.stderr.write(`${launch.provider}/${launch.model} agent ${agentId}\n${reason}; отчёт: ${path}\n`)
      writeAttempts()
      process.stderr.write(`${formatSummary({ launch, executor })}\n`)
      return ExitCode.ReviewFailed
    })
    .with({ kind: 'failed' }, ({ message }) => {
      writeAttempts()
      process.stderr.write(`ревью не состоялось: ${message}\n`)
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
  return `итог: ревьюер=${launch.provider}/${launch.model} исполнитель=${executor} тот_же_провайдер=${launch.provider === executor ? 'да' : 'нет'}`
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
      message: `версия демона Paseo ${daemon ?? 'неизвестна'} не распознана (SDK ${sdk} в run-reviewer.ts): обнови Paseo или ${PIN_HINT}`,
    }
  }

  const [daemonMajor, daemonMinor] = daemonParts
  const [sdkMajor, sdkMinor] = sdkParts
  if (daemonMajor !== sdkMajor) {
    return { kind: 'setup-error', message: `мажорная версия демона Paseo ${daemon} не совпадает с SDK ${sdk} в run-reviewer.ts: ${PIN_HINT}` }
  }
  if (Bun.semver.order(daemon, sdk) < 0) {
    return {
      kind: 'setup-error',
      message: `демон Paseo ${daemon} старше SDK ${sdk} в run-reviewer.ts: обнови Paseo до ${sdk} или новее`,
    }
  }
  if (daemonMinor !== sdkMinor) {
    return { kind: 'warn', message: `предупреждение: демон Paseo ${daemon} новее SDK ${sdk} в run-reviewer.ts, продолжаю; ${PIN_HINT}` }
  }

  return { kind: 'ok' }
}

function parseVersion(version: string | null): [number, number] | null {
  const parts = version?.match(SEMVER)

  return parts ? [Number(parts[1]), Number(parts[2])] : null
}

function formatProtocolRejected(): string {
  return `демон Paseo отклонил протокол SDK ${PASEO_SDK_VERSION} в run-reviewer.ts (incompatible_protocol): ${PIN_HINT}`
}

function readCleanTree(worktree: string): TreeState {
  const state = readTree(worktree)
  if (state.status !== '') {
    throw new ReviewerExit(ExitCode.BadInput, `дерево не чистое, ревью не запускается: ${worktree}\n${state.status}`)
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
      `дерево изменилось во время ревью: ${worktree}`,
      `HEAD: ${before.head} -> ${after.head}`,
      'git status --porcelain после ревью:',
      after.status,
    ].join('\n'),
  )
}

function readTree(worktree: string): TreeState {
  const head = git(['-C', worktree, 'rev-parse', '--verify', 'HEAD'])
  if (head === null) throw new ReviewerExit(ExitCode.BadInput, `не git-репозиторий или нет HEAD: ${worktree}`)

  const status = git(['--no-optional-locks', '-C', worktree, 'status', '--porcelain'])
  if (status === null) throw new ReviewerExit(ExitCode.BadInput, `git status не выполнился: ${worktree}`)

  return { head: head.trim(), status: status.trimEnd() }
}

function git(args: string[]): string | null {
  const result = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' })

  return result.exitCode === 0 ? result.stdout.toString() : null
}

async function readBrief(path: string): Promise<string> {
  if (path === STDIN_BRIEF) {
    const text = await Bun.stdin.text()
    if (text.trim() === '') throw new ReviewerExit(ExitCode.BadInput, 'задание на stdin пустое')

    return text
  }

  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  if (text.trim() === '') throw new ReviewerExit(ExitCode.BadInput, `файл задания не найден или пуст: ${path}`)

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
  if (executor === undefined) throw new ReviewerExit(ExitCode.BadInput, `неизвестный --executor: ${values.executor ?? ''}\n${getUsageText()}`)

  const timeoutMin = values['timeout-min'] === undefined ? DEFAULT_TIMEOUT_MIN : Number(values['timeout-min'])
  if (!Number.isFinite(timeoutMin) || timeoutMin <= 0) {
    throw new ReviewerExit(ExitCode.BadInput, `--timeout-min должен быть положительным числом: ${values['timeout-min']}`)
  }

  const worktree = values.worktree ?? null
  if (worktree !== null && !isAbsolute(worktree)) throw new ReviewerExit(ExitCode.BadInput, `--worktree должен быть абсолютным путём: ${worktree}`)
  if (values['dry-run'] === true) return { dryRun: true, executor, worktree }
  if (worktree === null) throw new ReviewerExit(ExitCode.BadInput, `нет --worktree\n${getUsageText()}`)
  if (values.brief === undefined) throw new ReviewerExit(ExitCode.BadInput, `нет --brief\n${getUsageText()}`)

  return {
    dryRun: false,
    executor,
    worktree,
    brief: values.brief,
    title: values.title ?? null,
    timeoutMin,
    maxParallel: parseMaxParallel(process.env.REVIEW_MAX_PARALLEL),
  }
}

function parseMaxParallel(value: string | undefined): number {
  if (value === undefined || value === '') return DEFAULT_MAX_PARALLEL

  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ReviewerExit(ExitCode.BadInput, `REVIEW_MAX_PARALLEL должен быть целым числом больше нуля: ${value}`)
  }

  return parsed
}

function getUsageText(): string {
  return [
    'usage: run-reviewer.ts --worktree <abs> --brief <file|-> --executor <claude|codex|antigravity> [--title <s>] [--timeout-min <n>]',
    '       run-reviewer.ts --dry-run --executor <provider> [--worktree <abs>]',
    'env: REVIEW_<PROVIDER>_MODEL, REVIEW_<PROVIDER>_THINKING (PROVIDER = CODEX | CLAUDE), REVIEW_MAX_PARALLEL (по умолчанию 3)',
  ].join('\n')
}
