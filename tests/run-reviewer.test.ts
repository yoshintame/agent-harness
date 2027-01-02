import { afterAll, afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import type { PaseoAgentRunResult } from '@getpaseo/client'

import { acquireSlot, type ReviewSlot, tryLockFile, withReviewSlot } from '../.apm/skills/review-cycle/scripts/review-slot'
import { AgentRole } from '../.apm/skills/review-cycle/scripts/agent-role'
import { checkDaemonVersion } from '../.apm/skills/review-cycle/scripts/paseo-session'
import { type AgentPlacement, PlacementTimeUp, type WorkspaceSession, withPaseoWorkspace } from '../.apm/skills/review-cycle/scripts/paseo-workspace'
import {
  assessProviders,
  chooseReviewer,
  classifyError,
  classifyRun,
  getLaunchConfigs,
  isAuthOrOverloadError,
  isLimitError,
  isWindowExhausted,
  type LaunchFailure,
  loadProviderEntries,
  type PaseoSession,
  Provider,
  type ProviderEntry,
  type ProviderUsage,
  REVIEW_TIME_UP,
  reportResult,
  reviewWithFallback,
  type ReviewerLaunch,
  ReviewerExit,
  validateReport,
} from '../.apm/skills/review-cycle/scripts/run-reviewer'

const script = resolve(import.meta.dir, '..', '.apm', 'skills', 'review-cycle', 'scripts', 'run-reviewer.ts')
const worktree = '/repo/wt'
const launches = getLaunchConfigs({ worktree, env: {} })
const codexLaunch = launches[Provider.Codex] as ReviewerLaunch
const claudeLaunch = launches[Provider.Claude] as ReviewerLaunch
const allEnabled: ProviderEntry[] = [
  { provider: 'claude', enabled: true, status: 'ready' },
  { provider: 'codex', enabled: true, status: 'ready' },
  { provider: 'antigravity', enabled: true, status: 'ready' },
]
const scriptSlotRoot = mkdtempSync(join(tmpdir(), 'run-reviewer-script-slots-'))
const scriptSlotDir = join(scriptSlotRoot, 'heavy')
const codexLimitText = "You've hit your usage limit. Upgrade to Pro or try again at 3:14 PM."
const unsupportedModelText = "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account."
const codexModels = [{ id: 'gpt-6-luna' }, { id: 'gpt-5.6-luna' }]
const placementBasics = {
  projectId: null,
  ownWorkspaceId: null,
  callerAgentId: null,
  role: AgentRole.Reviewer,
}
const missingCodexModel = 'model gpt-6.2-sol is not in the Paseo list (available: gpt-6-luna, gpt-5.6-luna), REVIEW_CODEX_MODEL is not set'

afterAll(() => {
  rmSync(scriptSlotRoot, { recursive: true, force: true })
})

function assess(entries: ProviderEntry[], usage: ProviderUsage[] = [], launchFailures = new Map<Provider, LaunchFailure>()) {
  return assessProviders({ entries, usage, launches, launchFailures })
}

function pick(assessments: ReturnType<typeof assess>, executor: Provider) {
  return chooseReviewer({ assessments, executor }).launch
}

function reasons(assessments: ReturnType<typeof assess>) {
  return assessments.map(({ unavailable }) => unavailable?.text ?? null)
}

describe('getLaunchConfigs', () => {
  test('builds read-only launches for codex and claude and none for antigravity', () => {
    expect(launches).toEqual({
      [Provider.Codex]: {
        provider: Provider.Codex,
        model: 'gpt-6.2-sol',
        modelOverridden: false,
        thinking: 'high',
        modeId: 'auto',
        options: { sandbox_mode: 'read-only', approval_policy: 'never' },
      },
      [Provider.Claude]: {
        provider: Provider.Claude,
        model: 'claude-opus-5-5',
        modelOverridden: false,
        thinking: 'high',
        modeId: 'default',
        options: {
          disallowedTools: ['Edit', 'Write', 'NotebookEdit'],
          extraArgs: {
            'permission-mode': 'dontAsk',
            agent: 'reviewer',
            'strict-mcp-config': null,
            'mcp-config': '{"mcpServers":{}}',
          },
          settings: {
            permissions: { deny: ['Edit', 'Write', 'NotebookEdit'] },
            sandbox: {
              enabled: true,
              failIfUnavailable: true,
              allowUnsandboxedCommands: false,
              filesystem: { denyWrite: ['/repo/wt', '~'] },
            },
          },
        },
      },
    })
  })

  test('env overrides model and thinking per provider without touching the other', () => {
    const overridden = getLaunchConfigs({
      worktree,
      env: { REVIEW_CODEX_MODEL: 'gpt-7', REVIEW_CLAUDE_THINKING: 'max' },
    })

    expect([overridden.codex?.model, overridden.codex?.modelOverridden, overridden.codex?.thinking]).toEqual(['gpt-7', true, 'high'])
    expect([overridden.claude?.model, overridden.claude?.modelOverridden, overridden.claude?.thinking]).toEqual([
      'claude-opus-5-5',
      false,
      'max',
    ])
  })
})

describe('provider selection', () => {
  test('a claude executor gets codex as reviewer', () => {
    expect(pick(assess(allEnabled), Provider.Claude)).toEqual(codexLaunch)
  })

  test('a codex executor skips antigravity without a read-only config and gets claude', () => {
    const assessments = assess(allEnabled)

    expect(assessments).toEqual([
      { provider: Provider.Codex, launch: codexLaunch, unavailable: null },
      { provider: Provider.Antigravity, launch: null, unavailable: { kind: 'no-config', text: 'no read-only reviewer configuration' } },
      { provider: Provider.Claude, launch: claudeLaunch, unavailable: null },
    ])
    expect(pick(assessments, Provider.Codex)).toEqual(claudeLaunch)
  })

  test('when only the executor provider is available it reviews its own work', () => {
    const entries: ProviderEntry[] = [
      { provider: 'claude', enabled: true, status: 'ready' },
      { provider: 'codex', enabled: false, status: 'ready' },
    ]

    expect(pick(assess(entries), Provider.Claude)).toEqual(claudeLaunch)
  })

  test('a provider missing from the snapshot or disabled is unavailable', () => {
    const assessments = assess([{ provider: 'codex', enabled: false, status: 'ready' }])

    expect(reasons(assessments)).toEqual([
      'disabled in Paseo',
      'disabled in Paseo',
      'disabled in Paseo',
    ])
    expect(pick(assessments, Provider.Claude)).toBeNull()
  })

  test('codex with an exhausted window stays "available" in usage but is skipped, reset time in the reason', () => {
    const usage: ProviderUsage[] = [
      {
        providerId: 'codex',
        windows: [
          { id: 'five_hour', usedPct: 100, remainingPct: 0, resetsAt: '2026-12-03T14:33:36.000Z' },
          { id: 'weekly', usedPct: 9, remainingPct: 91, resetsAt: '2026-12-10T09:33:36.000Z' },
        ],
      },
    ]
    const assessments = assess(allEnabled, usage)

    expect(assessments[0]).toEqual({
      provider: Provider.Codex,
      launch: codexLaunch,
      unavailable: { kind: 'quota', text: 'quota window exhausted: five_hour (resets 2026-12-03T14:33:36.000Z)' },
    })
    expect(pick(assessments, Provider.Claude)).toEqual(claudeLaunch)
  })

  test('an exhausted window of another claude model does not block the reviewer model', () => {
    const usage: ProviderUsage[] = [
      { providerId: 'claude', windows: [{ id: 'weekly_model_fable', usedPct: 100, remainingPct: 0, resetsAt: null }] },
    ]

    expect(assess(allEnabled, usage)[2]?.unavailable).toBeNull()
  })

  test('an exhausted window of the reviewer model blocks claude', () => {
    const usage: ProviderUsage[] = [
      { providerId: 'claude', windows: [{ id: 'weekly_model_opus', usedPct: 100, remainingPct: 0, resetsAt: null }] },
    ]

    expect(assess(allEnabled, usage)[2]?.unavailable?.text).toBe('quota window exhausted: weekly_model_opus (resets unknown)')
  })

  test('an enabled provider whose snapshot status is not ready is skipped with the daemon error as the reason', () => {
    const entries: ProviderEntry[] = [
      { provider: 'claude', enabled: true, status: 'ready' },
      { provider: 'codex', enabled: true, status: 'error', error: 'codex binary not found' },
      { provider: 'antigravity', enabled: true, status: 'unavailable' },
    ]
    const assessments = assess(entries)

    expect(reasons(assessments)).toEqual([
      'not ready in Paseo (error): codex binary not found',
      'not ready in Paseo (unavailable)',
      null,
    ])
    expect(pick(assessments, Provider.Claude)).toEqual(claudeLaunch)
  })

  test('a provider still loading after the wait is skipped', () => {
    const entries: ProviderEntry[] = [
      { provider: 'claude', enabled: true, status: 'ready' },
      { provider: 'codex', enabled: true, status: 'loading' },
    ]

    expect(assess(entries)[0]?.unavailable?.text).toBe('not ready in Paseo (loading)')
  })

  test('a limit hit at launch removes the provider and the next one is picked', () => {
    const assessments = assess(allEnabled, [], new Map([[Provider.Codex, { reason: 'limit', message: codexLimitText }]]))

    expect(assessments[0]?.unavailable?.text).toBe(`hit a limit: ${codexLimitText}`)
    expect(pick(assessments, Provider.Claude)).toEqual(claudeLaunch)
  })

  test('a provider that failed to start is removed with its error as the reason', () => {
    const assessments = assess(allEnabled, [], new Map([[Provider.Codex, { reason: 'provider', message: 'spawn codex ENOENT' }]]))

    expect(assessments[0]?.unavailable?.text).toBe('provider refused: spawn codex ENOENT')
    expect(pick(assessments, Provider.Claude)).toEqual(claudeLaunch)
  })

  test('a default model missing from the Paseo list makes the provider unavailable and counts as a failed attempt', () => {
    const entries: ProviderEntry[] = allEnabled.map((entry) => (entry.provider === 'codex' ? { ...entry, models: codexModels } : entry))
    const assessments = assess(entries)

    expect(assessments[0]).toEqual({
      provider: Provider.Codex,
      launch: codexLaunch,
      unavailable: { kind: 'missing-model', text: missingCodexModel },
    })
    expect(pick(assessments, Provider.Claude)).toEqual(claudeLaunch)
    expect(chooseReviewer({ assessments, executor: Provider.Claude }).attempts).toEqual([
      { provider: Provider.Codex, model: 'gpt-6.2-sol', reason: missingCodexModel },
    ])
  })

  test('a model listed by id or alias passes the check', () => {
    const entries: ProviderEntry[] = [
      { provider: 'codex', enabled: true, status: 'ready', models: [{ id: 'gpt-6.2', aliases: ['gpt-6.2-sol'] }] },
      { provider: 'claude', enabled: true, status: 'ready', models: [{ id: 'claude-opus-5-5' }] },
    ]

    expect(reasons(assess(entries))).toEqual([null, 'disabled in Paseo', null])
  })

  test('an explicit REVIEW_<PROVIDER>_MODEL is launched even when Paseo does not list it', () => {
    const overridden = getLaunchConfigs({ worktree, env: { REVIEW_CODEX_MODEL: 'gpt-7' } })
    const entries: ProviderEntry[] = [{ provider: 'codex', enabled: true, status: 'ready', models: codexModels }]
    const assessments = assessProviders({ entries, usage: [], launches: overridden, launchFailures: new Map() })

    expect(assessments[0]?.unavailable).toBeNull()
  })

  test('a missing model of the executor provider is not an attempt when another provider reviews', () => {
    const entries: ProviderEntry[] = allEnabled.map((entry) => (entry.provider === 'codex' ? { ...entry, models: codexModels } : entry))

    expect(chooseReviewer({ assessments: assess(entries), executor: Provider.Codex }).attempts).toEqual([])
  })

  test('with every provider exhausted nothing is picked', () => {
    const failures = new Map<Provider, LaunchFailure>([
      [Provider.Codex, { reason: 'limit', message: codexLimitText }],
      [Provider.Claude, { reason: 'limit', message: 'rate limit' }],
    ])

    expect(chooseReviewer({ assessments: assess(allEnabled, [], failures), executor: Provider.Claude })).toEqual({
      launch: null,
      attempts: [
        { provider: Provider.Codex, model: 'gpt-6.2-sol', reason: `hit a limit: ${codexLimitText}` },
        { provider: Provider.Claude, model: 'claude-opus-5-5', reason: 'hit a limit: rate limit' },
      ],
    })
  })

  test('a provider skipped for quota, readiness or config is not a failed attempt', () => {
    const usage: ProviderUsage[] = [{ providerId: 'codex', windows: [{ id: 'five_hour', usedPct: 100 }] }]

    expect(chooseReviewer({ assessments: assess(allEnabled, usage), executor: Provider.Claude })).toEqual({
      launch: claudeLaunch,
      attempts: [],
    })
  })
})

describe('loadProviderEntries', () => {
  const ready: ProviderEntry[] = [{ provider: 'codex', enabled: true, status: 'ready' }]
  const loading: ProviderEntry[] = [{ provider: 'codex', enabled: true, status: 'loading' }]

  function fakeProviders(snapshot: ProviderEntry[], waitForReady: (options: unknown) => Promise<{ entries: ProviderEntry[] }>) {
    const wait = mock(waitForReady)
    const providers = {
      snapshot: async () => ({ entries: snapshot }),
      waitForReady: wait,
      listUsage: async () => ({ providers: [] }),
    } as unknown as PaseoSession['api']['providers']

    return { providers, wait }
  }

  test('a snapshot without loading entries is used as is', async () => {
    const { providers, wait } = fakeProviders(ready, async () => ({ entries: [] }))

    expect(await loadProviderEntries(providers)).toEqual(ready)
    expect(wait).not.toHaveBeenCalled()
  })

  test('a loading entry waits for provider discovery and uses the settled snapshot', async () => {
    const { providers, wait } = fakeProviders(loading, async () => ({ entries: ready }))

    expect(await loadProviderEntries(providers)).toEqual(ready)
    expect(wait.mock.calls).toEqual([[{ timeoutMs: 60_000 }]])
  })

  test('a wait that times out keeps the loading entry so the provider is skipped', async () => {
    const { providers } = fakeProviders(loading, () => Promise.reject(new Error('Timed out waiting for providers: codex')))

    expect(await loadProviderEntries(providers)).toEqual(loading)
  })
})

describe('isWindowExhausted', () => {
  test.each([
    [{ id: 'w', usedPct: 100, remainingPct: null }, true],
    [{ id: 'w', usedPct: null, remainingPct: 0 }, true],
    [{ id: 'w', usedPct: 99, remainingPct: 1 }, false],
    [{ id: 'w' }, false],
  ])('%o -> %p', (window, exhausted) => {
    expect(isWindowExhausted(window)).toBe(exhausted)
  })
})

describe('isAuthOrOverloadError', () => {
  test.each([
    ['401 Unauthorized', true],
    ['Not logged in · Please run /login', true],
    ['authentication_error: invalid x-api-key', true],
    ['Overloaded', true],
    [unsupportedModelText, false],
    ['the api key is read from the env in config.ts:12', false],
    ['returns 403 for anonymous users', false],
    ['boom', false],
  ])('%p -> %p', (message, matched) => {
    expect(isAuthOrOverloadError(message)).toBe(matched)
  })
})

describe('isLimitError', () => {
  test.each([
    [codexLimitText, true],
    ['429 Rate limit exceeded', true],
    ['Claude usage limit reached', true],
    ["You've hit your Opus limit · resets 6pm (Europe/Moscow)", true],
    ["You've hit your session limit · resets 5pm (Europe/Moscow)", true],
    ["You've hit your weekly limit · resets Dec 10, 9am (Europe/Moscow)", true],
    ["You've hit your limit · resets 3am (Europe/Moscow)", true],
    ['Opus weekly limit reached ∙ resets Oct 9, 10am', true],
    ['Claude AI usage limit reached|1764770400', true],
    ['spawn codex ENOENT', false],
    ['Claude Code process exited with code 1', false],
  ])('%p -> %p', (message, limit) => {
    expect(isLimitError(message)).toBe(limit)
  })
})

describe('checkDaemonVersion', () => {
  test.each([
    ['0.19.1', 'ok'],
    ['0.19.4', 'ok'],
    ['0.20.0', 'warn'],
    ['0.19.0', 'setup-error'],
    ['0.18.2', 'setup-error'],
    ['1.0.0', 'setup-error'],
    [null, 'setup-error'],
    ['dev', 'setup-error'],
    ['0.19.1-rc.1', 'setup-error'],
    ['0.19.1garbage', 'setup-error'],
    ['v0.19.1', 'setup-error'],
    ['0.20.0-rc.1', 'warn'],
    ['0.19.2+build.5', 'ok'],
  ])('daemon %p against sdk 0.19.1 -> %p', (daemon, kind) => {
    expect<string>(checkDaemonVersion({ daemon, sdk: '0.19.1' }).kind).toBe(kind)
  })

  test('a newer daemon minor warns with both versions', () => {
    const check = checkDaemonVersion({ daemon: '0.20.0', sdk: '0.19.1' })

    expect(check.kind === 'warn' && check.message.includes('0.20.0') && check.message.includes('0.19.1')).toBe(true)
  })

  test('an older daemon names both versions and asks to update Paseo', () => {
    expect(checkDaemonVersion({ daemon: '0.18.2', sdk: '0.19.1' })).toEqual({
      kind: 'setup-error',
      message: 'Paseo daemon 0.18.2 is older than SDK 0.19.1 in paseo-session.ts: update Paseo to 0.19.1 or newer',
    })
  })
})

describe('@getpaseo/client pin', () => {
  test('the script imports, PASEO_SDK_VERSION and package.json name the same version', () => {
    const names = readdirSync(dirname(script)).filter((name) => name.endsWith('.ts'))
    const scripts = names.map((name) => readFileSync(join(dirname(script), name), 'utf8'))
    const imported = scripts.flatMap((source) => [...source.matchAll(/'@getpaseo\/client@([^'/]+)/g)].map((found) => found[1]))
    const sdk = readFileSync(join(dirname(script), 'paseo-session.ts'), 'utf8').match(/const PASEO_SDK_VERSION = '([^']+)'/)?.[1]
    const manifest = JSON.parse(readFileSync(resolve(import.meta.dir, '..', 'package.json'), 'utf8')) as { dependencies: Record<string, string> }

    expect(names).toEqual(expect.arrayContaining(['paseo-session.ts', 'paseo-workspace.ts', 'run-reviewer.ts', 'start-executor.ts']))
    expect(imported).toHaveLength(6)
    expect(new Set([...imported, sdk, manifest.dependencies['@getpaseo/client']])).toEqual(new Set([sdk]))
  })
})

describe('classifyRun', () => {
  test('an idle run with text before the status line is a report', () => {
    const text = '\n\n---\n\nПроверил дифф.\nСТАТУС: готово\nнаходок нет'

    expect(classifyRun({ status: 'idle', error: null, lastMessage: text })).toEqual({ kind: 'report', text })
  })

  test('an idle run that reports failure is rejected with its text kept', () => {
    const text = 'СТАТУС: не удалось — нет доступа к файлу правил'

    expect(classifyRun({ status: 'idle', error: null, lastMessage: text })).toEqual({
      kind: 'rejected',
      text,
      reason: `reviewer did not confirm completion: ${text}`,
    })
  })

  test('a failure status line followed by a quoted ready line is rejected', () => {
    const text = 'Вступление.\nСТАТУС: не удалось — нет доступа к файлу правил\nОжидался формат:\nСТАТУС: готово'

    expect(classifyRun({ status: 'idle', error: null, lastMessage: text })).toEqual({
      kind: 'rejected',
      text,
      reason: 'reviewer did not confirm completion: СТАТУС: не удалось — нет доступа к файлу правил',
    })
  })

  test('a system error, even one quoting the status line, is an error to settle, not a report', () => {
    const text = '[System Error] crashed\nСТАТУС: готово'

    expect(classifyRun({ status: 'idle', error: null, lastMessage: text })).toEqual({
      kind: 'error',
      message: text,
      providerText: text,
      ownText: false,
    })
  })

  test('an idle run with no text is an error to settle', () => {
    expect(classifyRun({ status: 'idle', error: null, lastMessage: null })).toEqual({
      kind: 'error',
      message: 'agent finished without a reply',
      providerText: '',
      ownText: false,
    })
  })

  test('an error status matches provider patterns only against the error and a system error, never the reviewer text', () => {
    expect(classifyRun({ status: 'error', error: 'boom', lastMessage: 'проверил: api key берётся из env, 401 не ловится' })).toEqual({
      kind: 'error',
      message: 'boom',
      providerText: 'boom\n',
      ownText: true,
    })
    expect(classifyRun({ status: 'error', error: null, lastMessage: `[System Error] ${codexLimitText}` })).toEqual({
      kind: 'error',
      message: `[System Error] ${codexLimitText}`,
      providerText: `\n[System Error] ${codexLimitText}`,
      ownText: false,
    })
    expect(classifyRun({ status: 'error', error: null, lastMessage: ' ' })).toEqual({
      kind: 'error',
      message: 'agent failed without an error text',
      providerText: '\n',
      ownText: false,
    })
  })

  test('timeout and a pending permission are failures', () => {
    expect(classifyRun({ status: 'timeout', error: null, lastMessage: null })).toEqual({
      kind: 'failed',
      message: 'reviewer did not finish in time',
    })
    expect(classifyRun({ status: 'permission', error: null, lastMessage: null })).toEqual({
      kind: 'failed',
      message: 'reviewer stopped on a permission request',
    })
  })
})

describe('classifyError', () => {
  test('a limit falls back whether or not the reviewer worked', () => {
    for (const worked of [false, true]) {
      expect(classifyError({ message: 'm', providerText: codexLimitText, worked })).toEqual({
        kind: 'provider-failed',
        reason: 'limit',
        message: 'm',
      })
    }
  })

  test('any error before the reviewer worked falls back as a provider failure', () => {
    expect(classifyError({ message: 'Claude Code process exited with code 1', providerText: 'Claude Code process exited with code 1', worked: false })).toEqual({
      kind: 'provider-failed',
      reason: 'provider',
      message: 'Claude Code process exited with code 1',
    })
  })

  test('after work only auth and overload fall back, other provider-looking errors fail the review', () => {
    expect(classifyError({ message: 'm', providerText: 'Not logged in · Please run /login', worked: true }).kind).toBe('provider-failed')
    expect(classifyError({ message: 'm', providerText: 'Overloaded', worked: true }).kind).toBe('provider-failed')
    expect(classifyError({ message: 'm', providerText: unsupportedModelText, worked: true })).toEqual({ kind: 'failed', message: 'm' })
    expect(classifyError({ message: 'm', providerText: 'HTTP 403', worked: true })).toEqual({ kind: 'failed', message: 'm' })
  })
})

describe('validateReport', () => {
  test('an empty or blank report is invalid', () => {
    expect(validateReport(' \n')).toBe('empty report')
  })

  test('the status line must start a line', () => {
    expect(validateReport('\nитог: СТАТУС: готово')).toBe('report has no "СТАТУС: …" line: итог: СТАТУС: готово')
    expect(validateReport('итог\nСТАТУС: готово')).toBeNull()
  })

  test('the first status line must be exactly the ready line', () => {
    expect(validateReport('СТАТУС: готово, но не всё\nСТАТУС: готово')).toBe(
      'reviewer did not confirm completion: СТАТУС: готово, но не всё',
    )
    expect(validateReport('СТАТУС: готово\r\nнаходок нет')).toBeNull()
  })
})

interface FakeRun {
  status: PaseoAgentRunResult['status']
  error?: string
  lastMessage?: string
  pending?: string[]
}

interface FakeAttempt {
  createError?: Error
  runs?: FakeRun[]
  beforeRun?: () => void | Promise<void>
  waitError?: Error
  timeline?: string[] | Error
}

function fakeSession(attempts: FakeAttempt[]) {
  const created: string[] = []
  const envs: Array<Record<string, string> | undefined> = []
  const denied: Array<{ agentId: string; requestId: string; behavior: string }> = []
  const archived: string[] = []
  const cancelled: string[] = []
  const interrupt = new AbortController()
  const timelines = new Map<string, FakeAttempt['timeline']>()
  const placement = {
    signal: interrupt.signal,
    createAgent: async ({ config, env }: { config: { provider: string }; env?: Record<string, string> }) => {
      const attempt = attempts[created.length] ?? {}
      created.push(config.provider)
      envs.push(env)
      if (attempt.createError !== undefined) throw attempt.createError

      const id = `agent-${created.length}`
      const runs = [...(attempt.runs ?? [])]
      timelines.set(id, attempt.timeline)

      return {
        id,
        waitForFinish: async () => {
          await attempt.beforeRun?.()
          if (attempt.waitError !== undefined) throw attempt.waitError
          const run = runs.shift() ?? { status: 'timeout' }

          return {
            status: run.status,
            error: run.error ?? null,
            lastMessage: run.lastMessage ?? null,
            final: { pendingPermissions: (run.pending ?? []).map((requestId) => ({ id: requestId, name: 'Write' })) },
          }
        },
        archive: async () => {
          archived.push(id)
          return { archivedAt: '' }
        },
      }
    },
  } as unknown as AgentPlacement
  const session = {
    api: { providers: {} },
    daemon: {
      cancelAgent: async (agentId: string) => {
        cancelled.push(agentId)
      },
      archiveAgent: async () => ({}),
      fetchAgentTimeline: async (agentId: string) => {
        const timeline = timelines.get(agentId) ?? []
        if (timeline instanceof Error) throw timeline

        return { error: null, entries: timeline.map((type) => ({ item: { type, text: 'x' } })) }
      },
      respondToPermissionAndWait: async (agentId: string, requestId: string, response: { behavior: string }) => {
        denied.push({ agentId, requestId, behavior: response.behavior })
        return {}
      },
    },
  } as unknown as PaseoSession

  return { session, placement, interrupt, created, envs, denied, archived, cancelled }
}

type FakeSession = ReturnType<typeof fakeSession>

describe('reviewWithFallback', () => {
  const report = 'Вступление.\nСТАТУС: готово\nнаходок нет'
  let dir: string
  let repo: string
  let head: string
  let stderr: string[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'run-reviewer-fallback-'))
    repo = join(dir, 'repo')
    git(['init', '-q', repo])
    commit(repo, 'init')
    head = gitOut(['-C', repo, 'rev-parse', 'HEAD'])
    stderr = []
    spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk))
      return true
    })
  })

  afterEach(() => {
    setSystemTime()
    mock.restore()
    rmSync(dir, { recursive: true, force: true })
  })

  function review(fake: FakeSession, deadline = Date.now() + 60_000) {
    return reviewWithFallback({
      session: fake.session,
      placement: fake.placement,
      assess: (launchFailures) => assess(allEnabled, [], launchFailures),
      executor: Provider.Claude,
      worktree: repo,
      before: { head, status: '' },
      title: 'ревью',
      prompt: 'проверь',
      deadline,
    })
  }

  test('a review whose time is up before the first attempt starts no agent and fails the review', async () => {
    const fake = fakeSession([{ runs: [{ status: 'idle', lastMessage: report }] }])
    const deadline = Date.now()
    setSystemTime(new Date(deadline))

    const result = await review(fake, deadline)

    expect(result).toEqual({ kind: 'failed', message: 'review time ran out before a reviewer started', attempts: [] })
    expect(fake.created).toEqual([])
    expect(reportResult({ result, executor: Provider.Claude })).toBe(1)
  })

  test('when the time runs out during a failed attempt, the next provider is not tried', async () => {
    const fake = fakeSession([{ createError: new Error('spawn codex ENOENT') }, { runs: [{ status: 'idle', lastMessage: report }] }])
    const deadline = Date.now() + 60_000
    const createAgent = fake.placement.createAgent
    const placement = { ...fake.placement, createAgent: (options) => createAgent(options).finally(() => setSystemTime(new Date(deadline))) } satisfies AgentPlacement

    expect(await review({ ...fake, placement }, deadline)).toEqual({
      kind: 'failed',
      message: 'review time ran out before a reviewer started',
      attempts: [{ provider: Provider.Codex, model: 'gpt-6.2-sol', reason: 'provider refused: spawn codex ENOENT' }],
    })
    expect(fake.created).toEqual(['codex/gpt-6.2-sol'])
  })

  test('a create that fails with a non-limit error falls back to the next provider and says why', async () => {
    const fake = fakeSession([{ createError: new Error('spawn codex ENOENT') }, { runs: [{ status: 'idle', lastMessage: report }] }])

    expect(await review(fake)).toEqual({
      kind: 'report',
      text: report,
      launch: claudeLaunch,
      agentId: 'agent-2',
      attempts: [{ provider: Provider.Codex, model: 'gpt-6.2-sol', reason: 'provider refused: spawn codex ENOENT' }],
    })
    expect(fake.created).toEqual(['codex/gpt-6.2-sol', 'claude/claude-opus-5-5'])
    expect(stderr).toEqual([
      'antigravity skipped: no read-only reviewer configuration\n',
      'reviewer: codex/gpt-6.2-sol, thinking high\n',
      'attempt failed: codex/gpt-6.2-sol — provider refused: spawn codex ENOENT; switching\n',
      'codex skipped: provider refused: spawn codex ENOENT\n',
      'antigravity skipped: no read-only reviewer configuration\n',
      'reviewer: claude/claude-opus-5-5, thinking high\n',
      'agent: agent-2\n',
    ])
  })

  test('every reviewer launch marks the agent as a harness child session', async () => {
    const fake = fakeSession([{ createError: new Error('spawn codex ENOENT') }, { runs: [{ status: 'idle', lastMessage: report }] }])

    await review(fake)

    expect(fake.created).toEqual(['codex/gpt-6.2-sol', 'claude/claude-opus-5-5'])
    expect(fake.envs).toEqual([{ AGENT_HARNESS_CHILD: 'reviewer' }, { AGENT_HARNESS_CHILD: 'reviewer' }])
  })

  test('a run that errors before writing anything falls back like a limit', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: 'Codex exited before the first turn' }] },
      { runs: [{ status: 'idle', lastMessage: report }] },
    ])

    expect(await review(fake)).toEqual({
      kind: 'report',
      text: report,
      launch: claudeLaunch,
      agentId: 'agent-2',
      attempts: [{ provider: Provider.Codex, model: 'gpt-6.2-sol', reason: 'provider refused: Codex exited before the first turn' }],
    })
    expect(fake.archived).toEqual(['agent-1', 'agent-2'])
  })

  test('the incident: an unsupported model error after the agent was created falls back to the next provider', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: unsupportedModelText, lastMessage: `[System Error] ${unsupportedModelText}` }] },
      { runs: [{ status: 'idle', lastMessage: report }] },
    ])

    expect(await review(fake)).toEqual({
      kind: 'report',
      text: report,
      launch: claudeLaunch,
      agentId: 'agent-2',
      attempts: [{ provider: Provider.Codex, model: 'gpt-6.2-sol', reason: `provider refused: ${unsupportedModelText}` }],
    })
    expect(fake.created).toEqual(['codex/gpt-6.2-sol', 'claude/claude-opus-5-5'])
    expect(stderr).toContain(`attempt failed: codex/gpt-6.2-sol — provider refused: ${unsupportedModelText}; switching\n`)
  })

  test('an unknown error after the reviewer worked is a failed review without fallback', async () => {
    const fake = fakeSession([{ runs: [{ status: 'error', error: 'boom', lastMessage: 'читаю дифф' }], timeline: ['tool_call'] }])

    expect(await review(fake)).toEqual({ kind: 'failed', message: 'codex/gpt-6.2-sol, thinking high: boom', attempts: [] })
    expect(fake.created).toEqual(['codex/gpt-6.2-sol'])
  })

  test('an unknown error with only the error echoed in the timeline falls back', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: 'boom', lastMessage: 'boom' }], timeline: ['user_message', 'error'] },
      { runs: [{ status: 'idle', lastMessage: report }] },
    ])

    expect((await review(fake)).kind).toBe('report')
    expect(fake.created).toEqual(['codex/gpt-6.2-sol', 'claude/claude-opus-5-5'])
  })

  test('a partial review mentioning api keys or 401 after real work fails the review instead of falling back', async () => {
    const fake = fakeSession([
      {
        runs: [{ status: 'error', error: 'stream closed', lastMessage: 'Нашёл: api key читается без проверки, на 401 нет ретрая' }],
        timeline: ['tool_call'],
      },
    ])

    expect(await review(fake)).toEqual({ kind: 'failed', message: 'codex/gpt-6.2-sol, thinking high: stream closed', attempts: [] })
    expect(fake.created).toEqual(['codex/gpt-6.2-sol'])
  })

  test('an auth error after real work still falls back', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: 'Not logged in · Please run /login', lastMessage: 'читаю дифф' }], timeline: ['tool_call'] },
      { runs: [{ status: 'idle', lastMessage: report }] },
    ])

    expect((await review(fake)).kind).toBe('report')
    expect(fake.created).toEqual(['codex/gpt-6.2-sol', 'claude/claude-opus-5-5'])
  })

  test.each([
    ['falls back when the timeline shows no work', ['user_message'], 'report', ['codex/gpt-6.2-sol', 'claude/claude-opus-5-5']],
    ['fails the review after real work', ['tool_call'], 'failed', ['codex/gpt-6.2-sol']],
    ['fails the review when the timeline is unavailable', new Error('no timeline'), 'failed', ['codex/gpt-6.2-sol']],
  ])('a wait that throws after the agent was created %s', async (_, timeline, kind, created) => {
    const fake = fakeSession([
      { waitError: new Error('socket closed'), timeline },
      { runs: [{ status: 'idle', lastMessage: report }] },
    ])

    expect((await review(fake)).kind).toBe(kind)
    expect(fake.created).toEqual(created)
    expect(fake.archived).toEqual(created.map((_, index) => `agent-${index + 1}`))
  })

  test('without a timeline the reviewer counts as working when its last message is its own text', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: 'boom', lastMessage: 'читаю дифф' }], timeline: new Error('no timeline') },
    ])

    expect((await review(fake)).kind).toBe('failed')
    expect(fake.created).toEqual(['codex/gpt-6.2-sol'])
  })

  test('a codex model missing from the Paseo list is skipped without creating an agent and reported as an attempt', async () => {
    const fake = fakeSession([{ runs: [{ status: 'idle', lastMessage: report }] }])
    const entries: ProviderEntry[] = allEnabled.map((entry) => (entry.provider === 'codex' ? { ...entry, models: codexModels } : entry))
    const result = await reviewWithFallback({
      session: fake.session,
      placement: fake.placement,
      assess: (launchFailures) => assess(entries, [], launchFailures),
      executor: Provider.Claude,
      worktree: repo,
      before: { head, status: '' },
      title: 'ревью',
      prompt: 'проверь',
      deadline: Date.now() + 60_000,
    })

    expect(result).toEqual({
      kind: 'report',
      text: report,
      launch: claudeLaunch,
      agentId: 'agent-1',
      attempts: [{ provider: Provider.Codex, model: 'gpt-6.2-sol', reason: missingCodexModel }],
    })
    expect(fake.created).toEqual(['claude/claude-opus-5-5'])
    expect(stderr[0]).toBe(`codex skipped: ${missingCodexModel}\n`)
  })

  test('when every provider fails for provider reasons the result is no provider with all attempts', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: unsupportedModelText }] },
      { createError: new Error('Not logged in · Please run /login') },
    ])

    const result = await review(fake)

    expect(result.kind).toBe('no-provider')
    expect(result.attempts).toEqual([
      { provider: Provider.Codex, model: 'gpt-6.2-sol', reason: `provider refused: ${unsupportedModelText}` },
      { provider: Provider.Claude, model: 'claude-opus-5-5', reason: 'provider refused: Not logged in · Please run /login' },
    ])
  })

  test.each([
    ['an untracked file', (path: string) => writeFileSync(join(path, 'stray.txt'), 'x')],
    ['a new commit', (path: string) => commit(path, 'sneaky')],
  ])('%s appearing during a limited attempt stops before the fallback agent is created', async (_, change) => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: codexLimitText }], beforeRun: () => change(repo) },
      { runs: [{ status: 'idle', lastMessage: report }] },
    ])

    const error = await review(fake).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ReviewerExit)
    expect([(error as ReviewerExit).code, (error as ReviewerExit).message.split('\n')[0]]).toEqual([
      3,
      `tree changed during review: ${repo}`,
    ])
    expect(fake.created).toEqual(['codex/gpt-6.2-sol'])
  })

  test('one review slot is held across every fallback attempt and freed once at the end', async () => {
    const slotDir = join(dir, 'slots')
    mkdirSync(slotDir)
    const freeSlots: number[] = []
    const countFreeSlots = async () => {
      const taken: ReviewSlot[] = []
      while (true) {
        const slot = await acquireSlot({ dir: slotDir, slots: 2, timeoutMs: 0 }).catch(() => null)
        if (slot === null) break
        taken.push(slot)
      }
      for (const slot of taken) slot.release()

      return taken.length
    }
    const recordFreeSlots = async () => {
      freeSlots.push(await countFreeSlots())
    }
    const fake = fakeSession([
      { runs: [{ status: 'error', error: unsupportedModelText }], beforeRun: recordFreeSlots },
      { runs: [{ status: 'idle', lastMessage: report }], beforeRun: recordFreeSlots },
    ])

    const result = await withReviewSlot({ dir: slotDir, slots: 2, timeoutMs: 1000 }, () => review(fake))

    expect(result.kind).toBe('report')
    expect(fake.created).toEqual(['codex/gpt-6.2-sol', 'claude/claude-opus-5-5'])
    expect(freeSlots).toEqual([1, 1])
    expect(await countFreeSlots()).toBe(2)
  })

  test('an interrupt during the run cancels and archives the agent and ends the review without a fallback', async () => {
    const interrupted = new ReviewerExit(1, 'review interrupted by SIGINT')
    const fake: FakeSession = fakeSession([
      {
        beforeRun: () => {
          fake.interrupt.abort(interrupted)
          return new Promise(() => undefined)
        },
      },
      { runs: [{ status: 'idle', lastMessage: report }] },
    ])

    expect(await review(fake).catch((caught: unknown) => caught)).toBe(interrupted)
    expect([fake.created, fake.cancelled, fake.archived]).toEqual([['codex/gpt-6.2-sol'], ['agent-1'], ['agent-1']])
  })

  test('a failure to place the reviewer ends the review instead of counting as a provider failure', async () => {
    const placementFailure = new ReviewerExit(1, 'cannot prepare a Paseo workspace')
    const fake = fakeSession([{ createError: placementFailure }, { runs: [{ status: 'idle', lastMessage: report }] }])

    expect(await review(fake).catch((caught: unknown) => caught)).toBe(placementFailure)
    expect([fake.created, fake.cancelled, fake.archived]).toEqual([['codex/gpt-6.2-sol'], [], []])
  })

  test('a workspace lock that cannot be opened fails the review with exit 1 without marking any provider failed', async () => {
    const fake = fakeSession([{ runs: [{ status: 'idle', lastMessage: report }] }])
    const paseoCalls: string[] = []
    const record = (name: string) => async () => {
      paseoCalls.push(name)
      throw new Error(`${name} не должен вызываться`)
    }
    const workspaceSession = {
      api: {
        agents: { list: record('agents.list') },
        workspaces: { list: record('workspaces.list'), ref: record('workspaces.ref'), create: record('workspaces.create'), archive: record('workspaces.archive') },
        projects: { list: record('projects.list') },
      },
    } as unknown as WorkspaceSession
    const workspaceInput = { ...placementBasics, session: workspaceSession, worktree: repo, lockDir: join(dir, 'missing'), deadline: Date.now() + 60_000 }

    const error = await withPaseoWorkspace(workspaceInput, (placement) => review({ ...fake, placement })).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ReviewerExit)
    expect((error as ReviewerExit).code).toBe(1)
    expect((error as ReviewerExit).message).toStartWith(`cannot prepare a Paseo workspace for ${repo}: ENOENT`)
    expect(paseoCalls).toEqual([])
    expect(stderr.filter((line) => line.startsWith('attempt failed'))).toEqual([])
  })

  test('each permission request is denied once and waited for before the run resumes', async () => {
    const fake = fakeSession([
      {
        runs: [
          { status: 'permission', pending: ['p1'] },
          { status: 'permission', pending: ['p1', 'p2'] },
          { status: 'idle', lastMessage: report },
        ],
      },
    ])

    expect(await review(fake)).toEqual({ kind: 'report', text: report, launch: codexLaunch, agentId: 'agent-1', attempts: [] })
    expect(fake.denied).toEqual([
      { agentId: 'agent-1', requestId: 'p1', behavior: 'deny' },
      { agentId: 'agent-1', requestId: 'p2', behavior: 'deny' },
    ])
  })

  test('a request still pending after its denial ends the review instead of denying it again', async () => {
    const fake = fakeSession([
      {
        runs: [
          { status: 'permission', pending: ['p1'] },
          { status: 'permission', pending: ['p1'] },
        ],
      },
    ])

    expect(await review(fake)).toEqual({
      kind: 'failed',
      message: 'codex/gpt-6.2-sol, thinking high: reviewer stopped on a permission request',
      attempts: [],
    })
    expect(fake.denied).toEqual([{ agentId: 'agent-1', requestId: 'p1', behavior: 'deny' }])
  })
})

describe('reportResult summary line', () => {
  const report = 'Вступление.\nСТАТУС: готово\nнаходок нет'
  let dir: string
  let repo: string
  let head: string
  let stderr: string[]
  let stdout: string[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'run-reviewer-summary-'))
    repo = join(dir, 'repo')
    git(['init', '-q', repo])
    commit(repo, 'init')
    head = gitOut(['-C', repo, 'rev-parse', 'HEAD'])
    stderr = []
    stdout = []
    spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk))
      return true
    })
    spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stdout.push(String(chunk))
      return true
    })
  })

  afterEach(() => {
    setSystemTime()
    mock.restore()
    for (const path of [...stdout, ...stderr].flatMap((chunk) => chunk.match(/\S+\/report\.md/g) ?? [])) {
      rmSync(dirname(path), { recursive: true, force: true })
    }
    rmSync(dir, { recursive: true, force: true })
  })

  async function reviewAndReport(fake: FakeSession, executor: Provider) {
    const result = await reviewWithFallback({
      session: fake.session,
      placement: fake.placement,
      assess: (launchFailures) => assess(allEnabled, [], launchFailures),
      executor,
      worktree: repo,
      before: { head, status: '' },
      title: 'ревью',
      prompt: 'проверь',
      deadline: Date.now() + 60_000,
    })

    return reportResult({ result, executor })
  }

  test('a report by another provider ends stderr with a summary saying the providers differ', async () => {
    const fake = fakeSession([{ runs: [{ status: 'idle', lastMessage: report }] }])

    expect(await reviewAndReport(fake, Provider.Claude)).toBe(0)
    expect(stderr.at(-1)).toBe('result: reviewer=codex/gpt-6.2-sol executor=claude same_provider=no\n')
  })

  test('after a fallback to the executor provider the summary names the provider that wrote the report', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: codexLimitText }] },
      { runs: [{ status: 'idle', lastMessage: report }] },
    ])

    expect(await reviewAndReport(fake, Provider.Claude)).toBe(0)
    expect(stderr.filter((line) => line.startsWith('reviewer: '))).toEqual([
      'reviewer: codex/gpt-6.2-sol, thinking high\n',
      'reviewer: claude/claude-opus-5-5, thinking high\n',
    ])
    expect(stderr.slice(-2)).toEqual([
      `attempts: codex/gpt-6.2-sol — hit a limit: ${codexLimitText}\n`,
      'result: reviewer=claude/claude-opus-5-5 executor=claude same_provider=yes\n',
    ])
  })

  test('a report without fallback has no attempts line', async () => {
    const fake = fakeSession([{ runs: [{ status: 'idle', lastMessage: report }] }])

    await reviewAndReport(fake, Provider.Claude)

    expect(stderr.some((line) => line.startsWith('attempts:'))).toBe(false)
  })

  test('a genuine failure after a provider fallback exits 1 and still lists the failed attempts', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: unsupportedModelText }] },
      { runs: [{ status: 'timeout' }] },
    ])

    expect(await reviewAndReport(fake, Provider.Claude)).toBe(1)
    expect(stderr.slice(-2)).toEqual([
      `attempts: codex/gpt-6.2-sol — provider refused: ${unsupportedModelText}\n`,
      'review failed: claude/claude-opus-5-5, thinking high: reviewer did not finish in time\n',
    ])
  })

  test('a review whose time runs out while its next reviewer is being placed fails with the same line as an expired review and keeps the earlier attempts', async () => {
    const fake = fakeSession([{ createError: new Error('spawn codex ENOENT') }, { createError: new PlacementTimeUp(AgentRole.Reviewer) }])

    expect(await reviewAndReport(fake, Provider.Claude)).toBe(1)
    expect(stderr.slice(-2)).toEqual([
      'attempts: codex/gpt-6.2-sol — provider refused: spawn codex ENOENT\n',
      'review failed: review time ran out before a reviewer started\n',
    ])
    expect(fake.created).toEqual(['codex/gpt-6.2-sol', 'claude/claude-opus-5-5'])
  })

  test('a review whose time runs out while waiting for the workspace lock keeps the earlier attempts and fails with the same line as an expired review', async () => {
    const lockDir = join(dir, 'locks')
    mkdirSync(lockDir)
    const held = tryLockFile(join(lockDir, `workspace-${createHash('sha256').update(realpathSync(repo)).digest('hex').slice(0, 16)}.lock`))
    const paseoCalls: string[] = []
    const record = (name: string) => async () => {
      paseoCalls.push(name)
      throw new Error(`${name} must not be called`)
    }
    const workspaceSession = {
      api: {
        agents: { list: record('agents.list') },
        workspaces: { list: record('workspaces.list'), ref: record('workspaces.ref'), create: record('workspaces.create'), archive: record('workspaces.archive') },
        projects: { list: record('projects.list') },
      },
    } as unknown as WorkspaceSession
    const fake = fakeSession([{ runs: [{ status: 'idle', lastMessage: report }] }])
    const entries: ProviderEntry[] = allEnabled.map((entry) => (entry.provider === 'codex' ? { ...entry, models: codexModels } : entry))
    const deadline = Date.now() + 60_000
    const workspaceInput = { ...placementBasics, session: workspaceSession, worktree: repo, lockDir, deadline }

    const reviewing = withPaseoWorkspace(workspaceInput, (placement) =>
      reviewWithFallback({
        session: fake.session,
        placement,
        assess: (launchFailures) => assess(entries, [], launchFailures),
        executor: Provider.Claude,
        worktree: repo,
        before: { head, status: '' },
        title: 'ревью',
        prompt: 'проверь',
        deadline,
      }),
    )
    await Bun.sleep(300)
    setSystemTime(new Date(deadline))
    const result = await reviewing
    held?.release()

    expect(reportResult({ result, executor: Provider.Claude })).toBe(1)
    expect(stderr.slice(-2)).toEqual([
      `attempts: codex/gpt-6.2-sol — ${missingCodexModel}\n`,
      'review failed: review time ran out before a reviewer started\n',
    ])
    expect(paseoCalls).toEqual([])
  })

  test('a report without a valid status line exits 1 without trying another provider', async () => {
    const fake = fakeSession([{ runs: [{ status: 'idle', lastMessage: 'Посмотрел дифф, всё хорошо.' }] }])

    expect(await reviewAndReport(fake, Provider.Claude)).toBe(1)
    expect(fake.created).toEqual(['codex/gpt-6.2-sol'])
  })

  test('a rejected report also ends stderr with the summary', async () => {
    const fake = fakeSession([{ runs: [{ status: 'idle', lastMessage: 'СТАТУС: не удалось — нет файла правил' }] }])

    expect(await reviewAndReport(fake, Provider.Codex)).toBe(1)
    expect(stderr.at(-1)).toBe('result: reviewer=claude/claude-opus-5-5 executor=codex same_provider=no\n')
  })
})

describe('a daemon that rejects the protocol', () => {
  test.each([
    ['with hello.rejected', true],
    ['with a close reason only', false],
  ])('exits 5 %s', async (_, sendsRejection) => {
    using server = Bun.serve({
      port: 0,
      fetch: (request, server) => (server.upgrade(request) ? undefined : new Response(null, { status: 400 })),
      websocket: {
        message(ws) {
          if (sendsRejection) ws.send(JSON.stringify({ type: 'hello.rejected', reason: 'incompatible_protocol', accepts: ['password'] }))
          ws.close(4005, 'Incompatible protocol version')
        },
      },
    })
    const child = Bun.spawn([script, '--dry-run', '--executor', 'claude'], {
      env: { ...process.env, PASEO_LISTEN: `127.0.0.1:${server.port}` },
      stdout: 'ignore',
      stderr: 'pipe',
    })

    const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])

    expect(exitCode).toBe(5)
    expect(stderr.startsWith('Paseo daemon rejected the protocol of SDK')).toBe(true)
  }, 15_000)
})

describe('CLI input checks run before the daemon is contacted', () => {
  let dir: string
  let repo: string
  let brief: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'run-reviewer-'))
    repo = join(dir, 'repo')
    brief = join(dir, 'brief.md')
    git(['init', '-q', repo])
    commit(repo, 'init')
    writeFileSync(brief, 'проверь дифф\n')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('a dirty tree exits 2 and lists what is dirty', () => {
    writeFileSync(join(repo, 'stray.txt'), 'x')

    const result = runScript(['--worktree', repo, '--brief', brief, '--executor', 'claude'])

    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe(`tree not clean, review not started: ${repo}\n?? stray.txt\n`)
  })

  test('an empty brief exits 2', () => {
    writeFileSync(brief, '  \n')

    const result = runScript(['--worktree', repo, '--brief', brief, '--executor', 'claude'])

    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe(`brief file not found or empty: ${brief}\n`)
  })

  test('a directory without HEAD exits 2', () => {
    const empty = join(dir, 'empty')
    git(['init', '-q', empty])

    const result = runScript(['--worktree', empty, '--brief', brief, '--executor', 'claude'])

    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe(`not a git repository or no HEAD: ${empty}\n`)
  })

  test('an unknown executor exits 2', () => {
    const result = runScript(['--worktree', repo, '--brief', brief, '--executor', 'gemini'])

    expect(result.exitCode).toBe(2)
    expect(result.stderr.split('\n')[0]).toBe('unknown --executor: gemini')
  })

  test('a brief on stdin is accepted and the run reaches the daemon', () => {
    const result = runScript(['--worktree', repo, '--brief', '-', '--executor', 'claude'], 'проверь дифф\n')

    expect(result.exitCode).toBe(1)
    expect(result.stderr.startsWith('Paseo daemon unreachable at ws://127.0.0.1:1/ws')).toBe(true)
  }, 15_000)

  test.each([
    ['blank', '  \n'],
    ['absent', undefined],
  ])('a %s stdin brief exits 2', (_, input) => {
    const result = runScript(['--worktree', repo, '--brief', '-', '--executor', 'claude'], input)

    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe('brief on stdin is empty\n')
  })

  test.each(['0', '-1', '1.5', 'many'])('REVIEW_MAX_PARALLEL=%s exits 2', (value) => {
    const result = runScript(['--worktree', repo, '--brief', brief, '--executor', 'claude'], undefined, { REVIEW_MAX_PARALLEL: value })

    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe(`REVIEW_MAX_PARALLEL must be a positive integer: ${value}\n`)
  })

  test('a clean tree with a valid brief reaches the daemon', () => {
    const result = runScript(['--worktree', repo, '--brief', brief, '--executor', 'claude'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr.startsWith('Paseo daemon unreachable at ws://127.0.0.1:1/ws')).toBe(true)
  }, 15_000)
})

function git(args: string[]) {
  gitOut(args)
}

function gitOut(args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())

  return result.stdout.toString().trim()
}

function commit(repo: string, message: string) {
  git(['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', message])
}

function runScript(args: string[], input?: string, env: Record<string, string> = {}) {
  const result = Bun.spawnSync([script, ...args], {
    env: { ...process.env, PASEO_LISTEN: '127.0.0.1:1', HEAVY_DIR: scriptSlotDir, ...env },
    stdin: input === undefined ? 'ignore' : Buffer.from(input),
    stdout: 'pipe',
    stderr: 'pipe',
  })

  return { exitCode: result.exitCode, stderr: result.stderr.toString() }
}
