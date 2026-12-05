import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import type { PaseoAgentRunResult } from '@getpaseo/client'

import {
  acquireSlot,
  assessProviders,
  checkDaemonVersion,
  classifyRun,
  collectAttempts,
  getLaunchConfigs,
  getSlotDir,
  isLimitError,
  isProviderError,
  isWindowExhausted,
  type LaunchFailure,
  loadProviderEntries,
  type PaseoSession,
  pickReviewer,
  Provider,
  type ProviderEntry,
  type ProviderUsage,
  reportResult,
  reviewWithFallback,
  type ReviewerLaunch,
  ReviewerExit,
  type ReviewSlot,
  validateReport,
  withReviewSlot,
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
const scriptSlotDir = mkdtempSync(join(tmpdir(), 'run-reviewer-script-slots-'))
const codexLimitText = "You've hit your usage limit. Upgrade to Pro or try again at 3:14 PM."
const unsupportedModelText = "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account."
const codexModels = [{ id: 'gpt-6-luna' }, { id: 'gpt-5.6-luna' }]
const missingCodexModel = 'модели gpt-6.2-sol нет в списке Paseo (есть: gpt-6-luna, gpt-5.6-luna), REVIEW_CODEX_MODEL не задан'

afterAll(() => {
  rmSync(scriptSlotDir, { recursive: true, force: true })
})

function assess(entries: ProviderEntry[], usage: ProviderUsage[] = [], launchFailures = new Map<Provider, LaunchFailure>()) {
  return assessProviders({ entries, usage, launches, launchFailures })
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
    expect(pickReviewer({ assessments: assess(allEnabled), executor: Provider.Claude })).toEqual(codexLaunch)
  })

  test('a codex executor skips antigravity without a read-only config and gets claude', () => {
    const assessments = assess(allEnabled)

    expect(assessments).toEqual([
      { provider: Provider.Codex, launch: codexLaunch, unavailableReason: null, attempt: null },
      { provider: Provider.Antigravity, launch: null, unavailableReason: 'нет конфигурации ревьюера только для чтения', attempt: null },
      { provider: Provider.Claude, launch: claudeLaunch, unavailableReason: null, attempt: null },
    ])
    expect(pickReviewer({ assessments, executor: Provider.Codex })).toEqual(claudeLaunch)
  })

  test('when only the executor provider is available it reviews its own work', () => {
    const entries: ProviderEntry[] = [
      { provider: 'claude', enabled: true, status: 'ready' },
      { provider: 'codex', enabled: false, status: 'ready' },
    ]

    expect(pickReviewer({ assessments: assess(entries), executor: Provider.Claude })).toEqual(claudeLaunch)
  })

  test('a provider missing from the snapshot or disabled is unavailable', () => {
    const assessments = assess([{ provider: 'codex', enabled: false, status: 'ready' }])

    expect(assessments.map(({ unavailableReason }) => unavailableReason)).toEqual([
      'выключен в Paseo',
      'выключен в Paseo',
      'выключен в Paseo',
    ])
    expect(pickReviewer({ assessments, executor: Provider.Claude })).toBeNull()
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
      unavailableReason: 'исчерпано окно квоты five_hour (сброс 2026-12-03T14:33:36.000Z)',
      attempt: null,
    })
    expect(pickReviewer({ assessments, executor: Provider.Claude })).toEqual(claudeLaunch)
  })

  test('an exhausted window of another claude model does not block the reviewer model', () => {
    const usage: ProviderUsage[] = [
      { providerId: 'claude', windows: [{ id: 'weekly_model_fable', usedPct: 100, remainingPct: 0, resetsAt: null }] },
    ]

    expect(assess(allEnabled, usage)[2]?.unavailableReason).toBeNull()
  })

  test('an exhausted window of the reviewer model blocks claude', () => {
    const usage: ProviderUsage[] = [
      { providerId: 'claude', windows: [{ id: 'weekly_model_opus', usedPct: 100, remainingPct: 0, resetsAt: null }] },
    ]

    expect(assess(allEnabled, usage)[2]?.unavailableReason).toBe('исчерпано окно квоты weekly_model_opus (сброс неизвестно)')
  })

  test('an enabled provider whose snapshot status is not ready is skipped with the daemon error as the reason', () => {
    const entries: ProviderEntry[] = [
      { provider: 'claude', enabled: true, status: 'ready' },
      { provider: 'codex', enabled: true, status: 'error', error: 'codex binary not found' },
      { provider: 'antigravity', enabled: true, status: 'unavailable' },
    ]
    const assessments = assess(entries)

    expect(assessments.map(({ unavailableReason }) => unavailableReason)).toEqual([
      'не готов в Paseo (error): codex binary not found',
      'не готов в Paseo (unavailable)',
      null,
    ])
    expect(pickReviewer({ assessments, executor: Provider.Claude })).toEqual(claudeLaunch)
  })

  test('a provider still loading after the wait is skipped', () => {
    const entries: ProviderEntry[] = [
      { provider: 'claude', enabled: true, status: 'ready' },
      { provider: 'codex', enabled: true, status: 'loading' },
    ]

    expect(assess(entries)[0]?.unavailableReason).toBe('не готов в Paseo (loading)')
  })

  test('a limit hit at launch removes the provider and the next one is picked', () => {
    const assessments = assess(allEnabled, [], new Map([[Provider.Codex, { kind: 'limit', message: codexLimitText }]]))

    expect(assessments[0]?.unavailableReason).toBe(`упёрся в лимит: ${codexLimitText}`)
    expect(pickReviewer({ assessments, executor: Provider.Claude })).toEqual(claudeLaunch)
  })

  test('a provider that failed to start is removed with its error as the reason', () => {
    const assessments = assess(allEnabled, [], new Map([[Provider.Codex, { kind: 'provider-failed', message: 'spawn codex ENOENT' }]]))

    expect(assessments[0]?.unavailableReason).toBe('отказ провайдера: spawn codex ENOENT')
    expect(pickReviewer({ assessments, executor: Provider.Claude })).toEqual(claudeLaunch)
  })

  test('a default model missing from the Paseo list makes the provider unavailable and counts as a failed attempt', () => {
    const entries: ProviderEntry[] = allEnabled.map((entry) => (entry.provider === 'codex' ? { ...entry, models: codexModels } : entry))
    const assessments = assess(entries)

    expect(assessments[0]).toEqual({
      provider: Provider.Codex,
      launch: codexLaunch,
      unavailableReason: missingCodexModel,
      attempt: { provider: Provider.Codex, model: 'gpt-6.2-sol', reason: missingCodexModel },
    })
    expect(pickReviewer({ assessments, executor: Provider.Claude })).toEqual(claudeLaunch)
    expect(collectAttempts({ assessments, executor: Provider.Claude })).toEqual([assessments[0]?.attempt])
  })

  test('a model listed by id or alias passes the check', () => {
    const entries: ProviderEntry[] = [
      { provider: 'codex', enabled: true, status: 'ready', models: [{ id: 'gpt-6.2', aliases: ['gpt-6.2-sol'] }] },
      { provider: 'claude', enabled: true, status: 'ready', models: [{ id: 'claude-opus-5-5' }] },
    ]

    expect(assess(entries).map(({ unavailableReason }) => unavailableReason)).toEqual([null, 'выключен в Paseo', null])
  })

  test('an explicit REVIEW_<PROVIDER>_MODEL is launched even when Paseo does not list it', () => {
    const overridden = getLaunchConfigs({ worktree, env: { REVIEW_CODEX_MODEL: 'gpt-7' } })
    const entries: ProviderEntry[] = [{ provider: 'codex', enabled: true, status: 'ready', models: codexModels }]
    const assessments = assessProviders({ entries, usage: [], launches: overridden, launchFailures: new Map() })

    expect(assessments[0]?.unavailableReason).toBeNull()
  })

  test('a missing model of the executor provider is not an attempt when another provider reviews', () => {
    const entries: ProviderEntry[] = allEnabled.map((entry) => (entry.provider === 'codex' ? { ...entry, models: codexModels } : entry))

    expect(collectAttempts({ assessments: assess(entries), executor: Provider.Codex })).toEqual([])
  })

  test('with every provider exhausted nothing is picked', () => {
    const failures = new Map<Provider, LaunchFailure>([
      [Provider.Codex, { kind: 'limit', message: codexLimitText }],
      [Provider.Claude, { kind: 'limit', message: 'rate limit' }],
    ])

    expect(pickReviewer({ assessments: assess(allEnabled, [], failures), executor: Provider.Claude })).toBeNull()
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

describe('isProviderError', () => {
  test.each([
    [unsupportedModelText, true],
    ['model gpt-9 not found', true],
    ['Unknown model: claude-opus-9', true],
    ['401 Unauthorized', true],
    ['Not logged in · Please run /login', true],
    ['Overloaded', true],
    ['boom', false],
    ['Claude Code process exited with code 1', false],
    ['ревьюер не закончил за отведённое время', false],
  ])('%p -> %p', (message, provider) => {
    expect(isProviderError(message)).toBe(provider)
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
      message: 'демон Paseo 0.18.2 старше SDK 0.19.1 в run-reviewer.ts: обнови Paseo до 0.19.1 или новее',
    })
  })
})

describe('classifyRun', () => {
  test('an idle run with text before the status line is a report', () => {
    const text = '\n\n---\n\nПроверил дифф.\nСТАТУС: готово\nнаходок нет'

    expect(classifyRun({ status: 'idle', error: null, lastMessage: text, worked: true })).toEqual({ kind: 'report', text })
  })

  test('an idle run that reports failure is rejected with its text kept', () => {
    const text = 'СТАТУС: не удалось — нет доступа к файлу правил'

    expect(classifyRun({ status: 'idle', error: null, lastMessage: text, worked: true })).toEqual({
      kind: 'rejected',
      text,
      reason: `ревьюер не подтвердил готовность: ${text}`,
    })
  })

  test('a failure status line followed by a quoted ready line is rejected', () => {
    const text = 'Вступление.\nСТАТУС: не удалось — нет доступа к файлу правил\nОжидался формат:\nСТАТУС: готово'

    expect(classifyRun({ status: 'idle', error: null, lastMessage: text, worked: true })).toEqual({
      kind: 'rejected',
      text,
      reason: 'ревьюер не подтвердил готовность: СТАТУС: не удалось — нет доступа к файлу правил',
    })
  })

  test('an idle run whose last message is a system error about the limit is a limit', () => {
    const text = `[System Error] ${codexLimitText}`

    expect(classifyRun({ status: 'idle', error: null, lastMessage: text, worked: true })).toEqual({ kind: 'limit', message: text })
  })

  test('a system error that mentions the status line is still a failure, not a report', () => {
    const text = '[System Error] crashed\nСТАТУС: готово'

    expect(classifyRun({ status: 'idle', error: null, lastMessage: text, worked: true })).toEqual({ kind: 'failed', message: text })
  })

  test('a system error before any work, or a known provider error after work, is a provider failure', () => {
    const text = `[System Error] ${unsupportedModelText}`

    expect(classifyRun({ status: 'idle', error: null, lastMessage: '[System Error] crashed', worked: false })).toEqual({
      kind: 'provider-failed',
      message: '[System Error] crashed',
    })
    expect(classifyRun({ status: 'idle', error: null, lastMessage: text, worked: true })).toEqual({ kind: 'provider-failed', message: text })
  })

  test('an idle run with no text and no work is a provider failure, with work it is an empty report', () => {
    expect(classifyRun({ status: 'idle', error: null, lastMessage: null, worked: false })).toEqual({
      kind: 'provider-failed',
      message: 'агент завершился без ответа',
    })
    expect(classifyRun({ status: 'idle', error: null, lastMessage: null, worked: true })).toEqual({
      kind: 'rejected',
      text: '',
      reason: 'пустой отчёт',
    })
  })

  test('the incident: an unsupported model error after the agent was created is a provider failure', () => {
    expect(classifyRun({ status: 'error', error: unsupportedModelText, lastMessage: unsupportedModelText, worked: false })).toEqual({
      kind: 'provider-failed',
      message: unsupportedModelText,
    })
  })

  test('an error status with limit text is a limit, other errors fail', () => {
    expect(classifyRun({ status: 'error', error: codexLimitText, lastMessage: null, worked: false })).toEqual({
      kind: 'limit',
      message: codexLimitText,
    })
    expect(classifyRun({ status: 'error', error: 'boom', lastMessage: codexLimitText, worked: true })).toEqual({
      kind: 'failed',
      message: 'boom',
    })
  })

  test('an error status without error text falls back to the last message', () => {
    expect(classifyRun({ status: 'error', error: null, lastMessage: codexLimitText, worked: true })).toEqual({
      kind: 'limit',
      message: codexLimitText,
    })
  })

  test('an error before the reviewer did any work is a provider failure', () => {
    expect(classifyRun({ status: 'error', error: 'Claude Code process exited with code 1', lastMessage: null, worked: false })).toEqual({
      kind: 'provider-failed',
      message: 'Claude Code process exited with code 1',
    })
    expect(classifyRun({ status: 'error', error: null, lastMessage: ' ', worked: false })).toEqual({
      kind: 'provider-failed',
      message: 'агент завершился с ошибкой без текста',
    })
  })

  test('timeout and a pending permission are failures', () => {
    expect(classifyRun({ status: 'timeout', error: null, lastMessage: null, worked: false })).toEqual({
      kind: 'failed',
      message: 'ревьюер не закончил за отведённое время',
    })
    expect(classifyRun({ status: 'permission', error: null, lastMessage: null, worked: true })).toEqual({
      kind: 'failed',
      message: 'ревьюер остановился на запросе разрешения',
    })
  })
})

describe('validateReport', () => {
  test('an empty or blank report is invalid', () => {
    expect(validateReport(' \n')).toBe('пустой отчёт')
  })

  test('the status line must start a line', () => {
    expect(validateReport('\nитог: СТАТУС: готово')).toBe('в отчёте нет строки «СТАТУС: …»: итог: СТАТУС: готово')
    expect(validateReport('итог\nСТАТУС: готово')).toBeNull()
  })

  test('the first status line must be exactly the ready line', () => {
    expect(validateReport('СТАТУС: готово, но не всё\nСТАТУС: готово')).toBe(
      'ревьюер не подтвердил готовность: СТАТУС: готово, но не всё',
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
  timeline?: string[] | Error
}

function fakeSession(attempts: FakeAttempt[]) {
  const created: string[] = []
  const denied: Array<{ agentId: string; requestId: string; behavior: string }> = []
  const archived: string[] = []
  const timelines = new Map<string, FakeAttempt['timeline']>()
  const session = {
    api: {
      agents: {
        create: async ({ config }: { config: { provider: string } }) => {
          const attempt = attempts[created.length] ?? {}
          created.push(config.provider)
          if (attempt.createError !== undefined) throw attempt.createError

          const id = `agent-${created.length}`
          const runs = [...(attempt.runs ?? [])]
          timelines.set(id, attempt.timeline)

          return {
            id,
            waitForFinish: async () => {
              await attempt.beforeRun?.()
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
      },
      providers: {},
    },
    daemon: {
      cancelAgent: async () => undefined,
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

  return { session, created, denied, archived }
}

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
    mock.restore()
    rmSync(dir, { recursive: true, force: true })
  })

  function review(session: PaseoSession) {
    return reviewWithFallback({
      session,
      assess: (launchFailures) => assess(allEnabled, [], launchFailures),
      executor: Provider.Claude,
      worktree: repo,
      before: { head, status: '' },
      title: 'ревью',
      prompt: 'проверь',
      timeoutMs: 60_000,
    })
  }

  test('a create that fails with a non-limit error falls back to the next provider and says why', async () => {
    const fake = fakeSession([{ createError: new Error('spawn codex ENOENT') }, { runs: [{ status: 'idle', lastMessage: report }] }])

    expect(await review(fake.session)).toEqual({
      kind: 'report',
      text: report,
      launch: claudeLaunch,
      agentId: 'agent-2',
      attempts: [{ provider: Provider.Codex, model: 'gpt-6.2-sol', reason: 'spawn codex ENOENT' }],
    })
    expect(fake.created).toEqual(['codex/gpt-6.2-sol', 'claude/claude-opus-5-5'])
    expect(stderr).toEqual([
      'antigravity пропущен: нет конфигурации ревьюера только для чтения\n',
      'ревьюер: codex/gpt-6.2-sol, thinking high\n',
      'попытка не удалась: codex/gpt-6.2-sol — отказ провайдера: spawn codex ENOENT; переключаюсь\n',
      'codex пропущен: отказ провайдера: spawn codex ENOENT\n',
      'antigravity пропущен: нет конфигурации ревьюера только для чтения\n',
      'ревьюер: claude/claude-opus-5-5, thinking high\n',
      'agent: agent-2\n',
    ])
  })

  test('a run that errors before writing anything falls back like a limit', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: 'Codex exited before the first turn' }] },
      { runs: [{ status: 'idle', lastMessage: report }] },
    ])

    expect(await review(fake.session)).toEqual({
      kind: 'report',
      text: report,
      launch: claudeLaunch,
      agentId: 'agent-2',
      attempts: [{ provider: Provider.Codex, model: 'gpt-6.2-sol', reason: 'Codex exited before the first turn' }],
    })
    expect(fake.archived).toEqual(['agent-1', 'agent-2'])
  })

  test('the incident: an unsupported model error after the agent was created falls back to the next provider', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: unsupportedModelText, lastMessage: `[System Error] ${unsupportedModelText}` }] },
      { runs: [{ status: 'idle', lastMessage: report }] },
    ])

    expect(await review(fake.session)).toEqual({
      kind: 'report',
      text: report,
      launch: claudeLaunch,
      agentId: 'agent-2',
      attempts: [{ provider: Provider.Codex, model: 'gpt-6.2-sol', reason: unsupportedModelText }],
    })
    expect(fake.created).toEqual(['codex/gpt-6.2-sol', 'claude/claude-opus-5-5'])
    expect(stderr).toContain(`попытка не удалась: codex/gpt-6.2-sol — отказ провайдера: ${unsupportedModelText}; переключаюсь\n`)
  })

  test('an unknown error after the reviewer worked is a failed review without fallback', async () => {
    const fake = fakeSession([{ runs: [{ status: 'error', error: 'boom', lastMessage: 'читаю дифф' }], timeline: ['tool_call'] }])

    expect(await review(fake.session)).toEqual({ kind: 'failed', message: 'codex/gpt-6.2-sol, thinking high: boom', attempts: [] })
    expect(fake.created).toEqual(['codex/gpt-6.2-sol'])
  })

  test('an unknown error with only the error echoed in the timeline falls back', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: 'boom', lastMessage: 'boom' }], timeline: ['user_message', 'error'] },
      { runs: [{ status: 'idle', lastMessage: report }] },
    ])

    expect((await review(fake.session)).kind).toBe('report')
    expect(fake.created).toEqual(['codex/gpt-6.2-sol', 'claude/claude-opus-5-5'])
  })

  test('without a timeline the reviewer counts as working when its last message is its own text', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: 'boom', lastMessage: 'читаю дифф' }], timeline: new Error('no timeline') },
    ])

    expect((await review(fake.session)).kind).toBe('failed')
    expect(fake.created).toEqual(['codex/gpt-6.2-sol'])
  })

  test('a codex model missing from the Paseo list is skipped without creating an agent and reported as an attempt', async () => {
    const fake = fakeSession([{ runs: [{ status: 'idle', lastMessage: report }] }])
    const entries: ProviderEntry[] = allEnabled.map((entry) => (entry.provider === 'codex' ? { ...entry, models: codexModels } : entry))
    const result = await reviewWithFallback({
      session: fake.session,
      assess: (launchFailures) => assess(entries, [], launchFailures),
      executor: Provider.Claude,
      worktree: repo,
      before: { head, status: '' },
      title: 'ревью',
      prompt: 'проверь',
      timeoutMs: 60_000,
    })

    expect(result).toEqual({
      kind: 'report',
      text: report,
      launch: claudeLaunch,
      agentId: 'agent-1',
      attempts: [{ provider: Provider.Codex, model: 'gpt-6.2-sol', reason: missingCodexModel }],
    })
    expect(fake.created).toEqual(['claude/claude-opus-5-5'])
    expect(stderr[0]).toBe(`codex пропущен: ${missingCodexModel}\n`)
  })

  test('when every provider fails for provider reasons the result is no provider with all attempts', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: unsupportedModelText }] },
      { createError: new Error('Not logged in · Please run /login') },
    ])

    const result = await review(fake.session)

    expect(result.kind).toBe('no-provider')
    expect(result.attempts).toEqual([
      { provider: Provider.Codex, model: 'gpt-6.2-sol', reason: unsupportedModelText },
      { provider: Provider.Claude, model: 'claude-opus-5-5', reason: 'Not logged in · Please run /login' },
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

    const error = await review(fake.session).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ReviewerExit)
    expect([(error as ReviewerExit).code, (error as ReviewerExit).message.split('\n')[0]]).toEqual([
      3,
      `дерево изменилось во время ревью: ${repo}`,
    ])
    expect(fake.created).toEqual(['codex/gpt-6.2-sol'])
  })

  test('one review slot is held across every fallback attempt and freed once at the end', async () => {
    const slotDir = join(dir, 'slots')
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

    const result = await withReviewSlot({ dir: slotDir, slots: 2, timeoutMs: 1000 }, () => review(fake.session))

    expect(result.kind).toBe('report')
    expect(fake.created).toEqual(['codex/gpt-6.2-sol', 'claude/claude-opus-5-5'])
    expect(freeSlots).toEqual([1, 1])
    expect(await countFreeSlots()).toBe(2)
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

    expect(await review(fake.session)).toEqual({ kind: 'report', text: report, launch: codexLaunch, agentId: 'agent-1', attempts: [] })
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

    expect(await review(fake.session)).toEqual({
      kind: 'failed',
      message: 'codex/gpt-6.2-sol, thinking high: ревьюер остановился на запросе разрешения',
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
    mock.restore()
    for (const path of [...stdout, ...stderr].flatMap((chunk) => chunk.match(/\S+\/report\.md/g) ?? [])) {
      rmSync(dirname(path), { recursive: true, force: true })
    }
    rmSync(dir, { recursive: true, force: true })
  })

  async function reviewAndReport(session: PaseoSession, executor: Provider) {
    const result = await reviewWithFallback({
      session,
      assess: (launchFailures) => assess(allEnabled, [], launchFailures),
      executor,
      worktree: repo,
      before: { head, status: '' },
      title: 'ревью',
      prompt: 'проверь',
      timeoutMs: 60_000,
    })

    return reportResult({ result, executor })
  }

  test('a report by another provider ends stderr with a summary saying the providers differ', async () => {
    const fake = fakeSession([{ runs: [{ status: 'idle', lastMessage: report }] }])

    expect(await reviewAndReport(fake.session, Provider.Claude)).toBe(0)
    expect(stderr.at(-1)).toBe('итог: ревьюер=codex/gpt-6.2-sol исполнитель=claude тот_же_провайдер=нет\n')
  })

  test('after a fallback to the executor provider the summary names the provider that wrote the report', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: codexLimitText }] },
      { runs: [{ status: 'idle', lastMessage: report }] },
    ])

    expect(await reviewAndReport(fake.session, Provider.Claude)).toBe(0)
    expect(stderr.filter((line) => line.startsWith('ревьюер: '))).toEqual([
      'ревьюер: codex/gpt-6.2-sol, thinking high\n',
      'ревьюер: claude/claude-opus-5-5, thinking high\n',
    ])
    expect(stderr.slice(-2)).toEqual([
      `попытки: codex/gpt-6.2-sol — ${codexLimitText}\n`,
      'итог: ревьюер=claude/claude-opus-5-5 исполнитель=claude тот_же_провайдер=да\n',
    ])
  })

  test('a report without fallback has no attempts line', async () => {
    const fake = fakeSession([{ runs: [{ status: 'idle', lastMessage: report }] }])

    await reviewAndReport(fake.session, Provider.Claude)

    expect(stderr.some((line) => line.startsWith('попытки:'))).toBe(false)
  })

  test('a genuine failure after a provider fallback exits 1 and still lists the failed attempts', async () => {
    const fake = fakeSession([
      { runs: [{ status: 'error', error: unsupportedModelText }] },
      { runs: [{ status: 'timeout' }] },
    ])

    expect(await reviewAndReport(fake.session, Provider.Claude)).toBe(1)
    expect(stderr.slice(-2)).toEqual([
      `попытки: codex/gpt-6.2-sol — ${unsupportedModelText}\n`,
      'ревью не состоялось: claude/claude-opus-5-5, thinking high: ревьюер не закончил за отведённое время\n',
    ])
  })

  test('a report without a valid status line exits 1 without trying another provider', async () => {
    const fake = fakeSession([{ runs: [{ status: 'idle', lastMessage: 'Посмотрел дифф, всё хорошо.' }] }])

    expect(await reviewAndReport(fake.session, Provider.Claude)).toBe(1)
    expect(fake.created).toEqual(['codex/gpt-6.2-sol'])
  })

  test('a rejected report also ends stderr with the summary', async () => {
    const fake = fakeSession([{ runs: [{ status: 'idle', lastMessage: 'СТАТУС: не удалось — нет файла правил' }] }])

    expect(await reviewAndReport(fake.session, Provider.Codex)).toBe(1)
    expect(stderr.at(-1)).toBe('итог: ревьюер=claude/claude-opus-5-5 исполнитель=codex тот_же_провайдер=нет\n')
  })
})

describe('review slots', () => {
  let dir: string
  let stderr: string[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'run-reviewer-slots-'))
    stderr = []
    spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk))
      return true
    })
  })

  afterEach(() => {
    mock.restore()
    rmSync(dir, { recursive: true, force: true })
  })

  test('the slot dir is the review pool under HEAVY_DIR, else under the temp dir', () => {
    expect(getSlotDir({ HEAVY_DIR: '/x/heavy' })).toBe('/x/heavy/review')
    expect(getSlotDir({})).toBe(join(tmpdir(), 'heavy', 'review'))
  })

  test('a reviewer beyond the cap waits with one stderr line and takes the first freed slot', async () => {
    const first = await acquireSlot({ dir, slots: 2, timeoutMs: 5000, pollMs: 10 })
    const second = await acquireSlot({ dir, slots: 2, timeoutMs: 5000, pollMs: 10 })
    let third = false
    const waiting = acquireSlot({ dir, slots: 2, timeoutMs: 5000, pollMs: 10 }).then((slot) => {
      third = true
      return slot
    })

    await Bun.sleep(100)
    expect(third).toBe(false)

    first.release()
    const slot = await waiting
    second.release()
    slot.release()

    expect(stderr).toEqual(['заняты все слоты ревью (2, REVIEW_MAX_PARALLEL), жду свободный до 0.08 мин\n'])
  })

  test('a reviewer that never gets a slot gives up with exit 1 after its wait budget', async () => {
    const held = await acquireSlot({ dir, slots: 1, timeoutMs: 1000 })

    const error = await acquireSlot({ dir, slots: 1, timeoutMs: 50, pollMs: 10 }).catch((caught: unknown) => caught)
    held.release()

    expect(error).toBeInstanceOf(ReviewerExit)
    expect((error as ReviewerExit).code).toBe(1)
    expect((error as ReviewerExit).message.startsWith('не дождался слота ревью')).toBe(true)
  })

  test('a review that throws frees its slot', async () => {
    const failed = await withReviewSlot({ dir, slots: 1, timeoutMs: 1000 }, () => Promise.reject(new Error('boom'))).catch(
      (error: unknown) => error,
    )

    const next = await acquireSlot({ dir, slots: 1, timeoutMs: 0 })
    next.release()

    expect((failed as Error).message).toBe('boom')
  })

  test('a slot held by a killed process is free again without waiting', async () => {
    const holder = Bun.spawn(
      [
        process.execPath,
        '-e',
        `const { acquireSlot } = await import(${JSON.stringify(script)}); await acquireSlot({ dir: ${JSON.stringify(dir)}, slots: 1, timeoutMs: 1000 }); console.log('held'); await Bun.sleep(60_000)`,
      ],
      { stdout: 'pipe', stderr: 'inherit' },
    )
    const reader = holder.stdout.getReader()
    const { value } = await reader.read()
    expect(new TextDecoder().decode(value).trim()).toBe('held')

    const blocked = await acquireSlot({ dir, slots: 1, timeoutMs: 0 }).catch((error: unknown) => error)
    expect(blocked).toBeInstanceOf(ReviewerExit)

    holder.kill('SIGKILL')
    await holder.exited

    const slot = await acquireSlot({ dir, slots: 1, timeoutMs: 0 })
    slot.release()
  }, 15_000)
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
    expect(stderr.startsWith('демон Paseo отклонил протокол SDK')).toBe(true)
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
    expect(result.stderr).toBe(`дерево не чистое, ревью не запускается: ${repo}\n?? stray.txt\n`)
  })

  test('an empty brief exits 2', () => {
    writeFileSync(brief, '  \n')

    const result = runScript(['--worktree', repo, '--brief', brief, '--executor', 'claude'])

    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe(`файл задания не найден или пуст: ${brief}\n`)
  })

  test('a directory without HEAD exits 2', () => {
    const empty = join(dir, 'empty')
    git(['init', '-q', empty])

    const result = runScript(['--worktree', empty, '--brief', brief, '--executor', 'claude'])

    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe(`не git-репозиторий или нет HEAD: ${empty}\n`)
  })

  test('an unknown executor exits 2', () => {
    const result = runScript(['--worktree', repo, '--brief', brief, '--executor', 'gemini'])

    expect(result.exitCode).toBe(2)
    expect(result.stderr.split('\n')[0]).toBe('неизвестный --executor: gemini')
  })

  test('a brief on stdin is accepted and the run reaches the daemon', () => {
    const result = runScript(['--worktree', repo, '--brief', '-', '--executor', 'claude'], 'проверь дифф\n')

    expect(result.exitCode).toBe(1)
    expect(result.stderr.startsWith('демон Paseo недоступен на ws://127.0.0.1:1/ws')).toBe(true)
  }, 15_000)

  test.each([
    ['blank', '  \n'],
    ['absent', undefined],
  ])('a %s stdin brief exits 2', (_, input) => {
    const result = runScript(['--worktree', repo, '--brief', '-', '--executor', 'claude'], input)

    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe('задание на stdin пустое\n')
  })

  test.each(['0', '-1', '1.5', 'many'])('REVIEW_MAX_PARALLEL=%s exits 2', (value) => {
    const result = runScript(['--worktree', repo, '--brief', brief, '--executor', 'claude'], undefined, { REVIEW_MAX_PARALLEL: value })

    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe(`REVIEW_MAX_PARALLEL должен быть целым числом больше нуля: ${value}\n`)
  })

  test('a clean tree with a valid brief reaches the daemon', () => {
    const result = runScript(['--worktree', repo, '--brief', brief, '--executor', 'claude'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr.startsWith('демон Paseo недоступен на ws://127.0.0.1:1/ws')).toBe(true)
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
