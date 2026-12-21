#!/usr/bin/env bun
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import {
  applyPaseoTitle,
  belongsToSession,
  FEATURE_REGEX,
  formatSessionName,
  isRecord,
  isStatusName,
  MAX_VISIBLE_LEN,
  nonEmpty,
  parseSessionName,
  promptDerivedTitle,
  type PaseoAgent,
  type ProviderKind,
  type ProviderTarget,
  providerTarget,
  readJsonLines,
  inspectPaseoAgent,
  readPaseoAgent,
  readProviderTitle,
  readString,
  readWorkspaceTitle,
  resolvePaseoAgent,
  runPaseo,
  SessionStatus,
  SLUG_REGEX,
  writeProviderTitle,
} from './lib/session-name'

type Plan =
  | { kind: 'model' }
  | { kind: 'adopt'; name: string }
  | { kind: 'handoff'; name: string; workspaceTitle: string }

interface Job {
  createdAt: number
  paseo: { agentId?: string; awaitAgentId?: string; workspaceId?: string }
  plan: Plan
  prompt: string
  promptTitle?: string
  target: ProviderTarget
}

interface NamerConfig {
  fallbackModel: string
  model: string
  opAccount?: string
  opReference?: string
}

interface ApiRequest {
  model: string
  prompt: string
}

const DEFAULT_MODEL = 'claude-haiku-5-5'
const DEFAULT_FALLBACK_MODEL = 'haiku'
const ANTHROPIC_VERSION = '2026-10-21'
const JOB_MAX_AGE_MS = 15 * 60_000
const JOB_RETENTION_MS = 14 * 24 * 60 * 60_000
const TRANSCRIPT_WAIT_MS = 30_000
const AGENT_RECORD_WAIT_MS = 10_000
const FOREIGN_AGENT = 'agent belongs to another session'
const OP_TIMEOUT_MS = 90_000
const API_TIMEOUT_MS = 30_000
const FALLBACK_TIMEOUT_MS = 120_000
const PROMPT_LIMIT = 6000
const PICKUP_REGEX = /^\s*[/$](?:dev-)?handoff-pickup\s+("[^"]+"|'[^']+'|\S+)(.*)$/
const NOTIFICATION_TITLE = 'Session naming'
const SYSTEM_PROMPT = [
  'You name coding-agent sessions from the first user prompt.',
  'Return a short English title for the task: 2 to 5 lowercase words joined by single hyphens, ASCII letters and digits only.',
  'Translate prompts in other languages. Describe the work, not the phrasing.',
  'No type prefix, no slash, no status, no punctuation, no quotes. Do not copy the first line of the prompt.',
].join(' ')

if (import.meta.main) await main(process.argv.slice(2))

async function main(argv: string[]): Promise<void> {
  const [command, arg] = argv
  if (command === 'prepare') {
    const job = prepare(await Bun.stdin.text())
    if (job === undefined) return
    if (arg === '--spawn') startDetached(job)
    else process.stdout.write(`${job}\n`)
    return
  }
  if (command === 'run' && arg !== undefined) return run(arg)
  if (command === 'api') return callApi(await Bun.stdin.text())
  process.stderr.write('usage: session-namer.ts prepare [--spawn] < hook-input.json | run <job-dir> | api < request.json\n')
  process.exit(2)
}

export function prepare(rawInput: string): string | undefined {
  if (nonEmpty(process.env.AGENT_HARNESS_CHILD) !== undefined) return
  const input = parseJson(rawInput)
  if (input === undefined) return
  const sessionId = readString(input.session_id)
  if (sessionId === undefined || sessionId.length === 0) return
  const kind: ProviderKind = 'turn_id' in input ? 'codex' : 'claude'
  const cwd = readString(input.cwd) ?? process.cwd()
  const prompt = readString(input.prompt) ?? ''
  const target = providerTarget({ id: sessionId, kind }, cwd, readString(input.transcript_path))

  if (readProviderTitle(target) !== undefined) return
  if (!isFirstPrompt(kind, target.kind === 'claude' ? target.transcriptPath : readString(input.transcript_path))) return

  const { agent, missingAgentId } = inspectPaseoAgent(sessionId)
  if (agent?.child === true) return
  const workspaceId = agent?.workspaceId ?? nonEmpty(process.env.PASEO_WORKSPACE_ID)
  const awaitAgentId = agent === undefined ? missingAgentId : undefined
  if (awaitAgentId !== undefined && workspaceId === undefined) return
  const promptTitle = promptDerivedTitle(prompt)
  const plan = planName(prompt, agent?.title, promptTitle, `${kind}:${sessionId}`)
  if (plan === undefined) return

  const root = stateRoot()
  mkdirSync(root, { recursive: true })
  pruneJobs(root)
  const jobDir = join(root, `${kind}-${sessionId.replace(/[^A-Za-z0-9_.-]/g, '_')}`)
  try {
    mkdirSync(jobDir)
  } catch {
    return
  }

  const job: Job = {
    createdAt: Date.now(),
    paseo: { agentId: agent?.id, awaitAgentId, workspaceId },
    plan,
    prompt: prompt.slice(0, PROMPT_LIMIT),
    promptTitle,
    target,
  }
  writeFileSync(join(jobDir, 'job.json'), JSON.stringify(job))
  return jobDir
}

function startDetached(jobDir: string): void {
  const log = openSync(join(jobDir, 'log'), 'a')
  try {
    spawn(process.execPath, [import.meta.path, 'run', jobDir], {
      detached: true,
      env: process.env,
      stdio: ['ignore', log, log],
    }).unref()
  } finally {
    closeSync(log)
  }
}

export function planName(
  prompt: string,
  agentTitle: string | undefined,
  promptTitle: string | undefined,
  sessionRef = '',
): Plan | undefined {
  const pickup = PICKUP_REGEX.exec(prompt.trimStart().split('\n')[0] ?? '')
  if (pickup !== null) {
    const force = (pickup[2] ?? '').split(/\s+/).some((token) => token === 'force' || token === '--force')
    return handoffPlan(unquote(pickup[1] ?? ''), promptTitle, sessionRef, force)
  }
  if (agentTitle !== undefined && agentTitle !== promptTitle && isStatusName(agentTitle)) {
    return { kind: 'adopt', name: agentTitle }
  }
  return { kind: 'model' }
}

function handoffPlan(rawPath: string, promptTitle: string | undefined, sessionRef: string, force: boolean): Plan | undefined {
  const path = rawPath.startsWith('~/') ? join(homedir(), rawPath.slice(2)) : rawPath
  const { consumedBy, fields } = readHandoffFields(path)
  if (!force && consumedBy.some((ref) => (ref.includes(':') ? ref : `claude:${ref}`) !== sessionRef)) return undefined
  const successor = fields.successor_name === undefined ? undefined : parseSessionName(fields.successor_name)
  const slug = distinctSlug(successor?.slug ?? slugFromFilename(path), promptTitle)
  const name = formatSessionName(SessionStatus.Active, slug, successor?.number)
  const given = fields.workspace_title
  const workspaceTitle =
    given !== undefined && isWorkspaceTitle(given) && !sameText(given, promptTitle) ? given : slug
  return { kind: 'handoff', name, workspaceTitle }
}

export function distinctSlug(slug: string, promptTitle: string | undefined): string {
  if (!sameText(slug, promptTitle)) return slug
  const words = slug.split('-')
  const suffix = words.at(-1) === 'task' ? 'work' : 'task'
  return [...words.slice(0, 4), suffix].join('-')
}

function sameText(value: string, promptTitle: string | undefined): boolean {
  return promptTitle !== undefined && value.trim().toLowerCase() === promptTitle.trim().toLowerCase()
}

export function readHandoffFields(path: string): { consumedBy: string[]; fields: Record<string, string> } {
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch {
    return { consumedBy: [], fields: {} }
  }
  const frontmatter = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(content)?.[1] ?? ''
  const fields: Record<string, string> = {}
  let consumedBy: string[] = []
  for (const line of frontmatter.split('\n')) {
    const consumed = /^consumed_by:[ \t]*\[(.*)\][ \t]*$/.exec(line)
    if (consumed !== null) consumedBy = (consumed[1] ?? '').split(',').map((ref) => ref.trim()).filter((ref) => ref.length > 0)
    const match = /^(successor_name|workspace_title):[ \t]*(".*")[ \t]*$/.exec(line)
    if (match === null) continue
    const [, key = '', raw = ''] = match
    const value = parseJsonValue(raw)
    if (typeof value === 'string' && value.length > 0) fields[key] = value
  }
  return { consumedBy, fields }
}

export function slugFromFilename(path: string): string {
  const words = basename(path)
    .replace(/\.md$/i, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0)
  while (words.length > 0 && /^[0-9]+$/.test(words[0] ?? '')) words.shift()
  const picked = words.slice(0, 5)
  if (picked.length === 0) return 'handoff-pickup'
  if (picked.length === 1) picked.push('handoff')
  return picked.join('-')
}

export function normalizeSlug(raw: string): string | undefined {
  const line = raw
    .trim()
    .split('\n')
    .map((candidate) => candidate.trim())
    .filter((candidate) => candidate.length > 0)
    .at(-1)
  if (line === undefined) return undefined
  const tail = line.replace(/^["'`]+|["'`.]+$/g, '').split('/').at(-1) ?? ''
  const words = tail
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .split('-')
    .filter((word) => word.length > 0)
    .slice(0, 5)
  const slug = words.join('-')
  return SLUG_REGEX.test(slug) ? slug : undefined
}

export async function run(jobDir: string): Promise<void> {
  const jobPath = join(jobDir, 'job.json')
  if (!existsSync(jobPath)) return
  try {
    finish(jobDir, await nameJob(readFileSync(jobPath, 'utf8')))
  } catch (error) {
    finish(jobDir, { status: 'failed', reason: `unexpected error: ${errorMessage(error)}` })
  }
}

async function nameJob(raw: string): Promise<Record<string, unknown>> {
  const job = parseJob(raw)
  if (job === undefined) return { status: 'failed', reason: 'invalid job file' }
  if (Date.now() - job.createdAt > JOB_MAX_AGE_MS) return { status: 'skipped', reason: 'stale job' }
  if (job.paseo.awaitAgentId !== undefined) {
    const agent = await waitForAgentRecord(job.paseo.awaitAgentId)
    if (agent === undefined) return { status: 'skipped', reason: 'paseo agent record missing' }
    if (agent.child) return { status: 'skipped', reason: 'paseo child agent' }
    if (!belongsToSession(agent, job.target.id)) return { status: 'skipped', reason: FOREIGN_AGENT }
    job.paseo.agentId = agent.id
    job.paseo.workspaceId ??= nonEmpty(agent.workspaceId)
  }

  const resolved = await resolveName(job)
  if (resolved === undefined) return { status: 'failed', reason: 'no name from the API or the fallback' }
  if (Date.now() - job.createdAt > JOB_MAX_AGE_MS) return { status: 'skipped', reason: 'late reply' }

  if (!(await waitForTranscript(job.target))) return { status: 'failed', reason: 'transcript did not appear' }
  if (readProviderTitle(job.target) !== undefined) {
    return { status: 'skipped', reason: 'session was named meanwhile', source: resolved.source }
  }

  try {
    await writeProviderTitle(job.target, resolved.name)
  } catch (error) {
    log(`provider rename failed: ${errorMessage(error)}`)
    return { status: 'failed', reason: 'provider rename failed', source: resolved.source }
  }

  const agent = applyAgentName(job, resolved.name)
  const workspace = agent?.outcome === FOREIGN_AGENT ? 'skipped' : applyWorkspaceTitle(job, agent?.workspaceId, resolved.workspaceTitle)
  return { status: 'named', name: resolved.name, source: resolved.source, agent: agent?.outcome, workspace }
}

async function resolveName(
  job: Job,
): Promise<{ name: string; source: string; workspaceTitle?: string } | undefined> {
  if (job.plan.kind === 'handoff') {
    return { name: job.plan.name, source: 'handoff', workspaceTitle: job.plan.workspaceTitle }
  }
  if (job.plan.kind === 'adopt') {
    const slug = parseSessionName(job.plan.name)?.slug
    return { name: job.plan.name, source: 'paseo-agent', workspaceTitle: slug === undefined ? undefined : distinctSlug(slug, job.promptTitle) }
  }

  const config = loadConfig()
  let apiError: string
  try {
    const slug = distinctSlug(await nameWithApi(job.prompt, config), job.promptTitle)
    return { name: formatSessionName(SessionStatus.Active, slug), source: 'api', workspaceTitle: slug }
  } catch (error) {
    apiError = errorMessage(error)
    log(`API naming failed: ${apiError}`)
  }

  try {
    const slug = distinctSlug(await nameWithFallback(job.prompt, config), job.promptTitle)
    notify(`Anthropic API naming failed (${apiError}); named the session with claude -p.`)
    return { name: formatSessionName(SessionStatus.Active, slug), source: 'fallback', workspaceTitle: slug }
  } catch (error) {
    log(`fallback naming failed: ${errorMessage(error)}`)
    notify(`Session naming failed: API (${apiError}) and claude -p fallback (${errorMessage(error)}).`)
    return undefined
  }
}

async function nameWithApi(prompt: string, config: NamerConfig): Promise<string> {
  const reference = config.opReference
  if (reference === undefined) throw new Error('no 1Password reference configured for the Anthropic API key')
  if (!reference.startsWith('op://')) throw new Error('the Anthropic API key reference is not an op:// reference')

  const env: Record<string, string | undefined> = { ...process.env, ANTHROPIC_API_KEY: reference }
  if (config.opAccount !== undefined) env.OP_ACCOUNT = config.opAccount
  const request: ApiRequest = { model: config.model, prompt }
  const result = await runProcess(['op', 'run', '--', process.execPath, import.meta.path, 'api'], {
    env,
    input: JSON.stringify(request),
    timeoutMs: OP_TIMEOUT_MS,
  })
  if (result.exitCode !== 0) throw new Error(`op run exited with ${result.exitCode}: ${lastLine(result.stderr)}`)
  const title = readString(parseJson(result.stdout)?.title)
  const slug = title === undefined ? undefined : normalizeSlug(title)
  if (slug === undefined) throw new Error('the API returned no valid title')
  return slug
}

async function nameWithFallback(prompt: string, config: NamerConfig): Promise<string> {
  const env: Record<string, string | undefined> = { ...process.env, AGENT_HARNESS_CHILD: '1' }
  delete env.CLAUDE_CODE_SESSION_ID
  delete env.CODEX_THREAD_ID
  const result = await runProcess(
    [
      'claude',
      '-p',
      '--model',
      config.fallbackModel,
      '--no-session-persistence',
      '--settings',
      '{"agent":""}',
      '--strict-mcp-config',
      '--tools',
      '',
      '--system-prompt',
      SYSTEM_PROMPT,
    ],
    {
      cwd: tmpdir(),
      env,
      input: `${wrapPrompt(prompt)}\n\nReply with the title only.`,
      timeoutMs: FALLBACK_TIMEOUT_MS,
    },
  )
  if (result.exitCode !== 0) throw new Error(`claude -p exited with ${result.exitCode}: ${lastLine(result.stderr)}`)
  const slug = normalizeSlug(result.stdout)
  if (slug === undefined) throw new Error('claude -p returned no valid title')
  return slug
}

async function callApi(rawRequest: string): Promise<void> {
  const key = process.env.ANTHROPIC_API_KEY
  if (key === undefined || key.length === 0 || key.startsWith('op://')) {
    process.stderr.write('session-namer: the Anthropic API key was not resolved\n')
    process.exit(1)
  }
  const request = parseJson(rawRequest)
  const model = readString(request?.model)
  const prompt = readString(request?.prompt)
  if (model === undefined || prompt === undefined) {
    process.stderr.write('session-namer: invalid API request\n')
    process.exit(1)
  }

  const base = (process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, '')
  let response: Response
  try {
    response = await fetch(`${base}/v1/messages`, {
      body: JSON.stringify({
        max_tokens: 1024,
        messages: [{ role: 'user', content: wrapPrompt(prompt) }],
        model,
        output_config: {
          effort: 'low',
          format: {
            type: 'json_schema',
            schema: {
              type: 'object',
              properties: { title: { type: 'string' } },
              required: ['title'],
              additionalProperties: false,
            },
          },
        },
        system: SYSTEM_PROMPT,
      }),
      headers: {
        'anthropic-version': ANTHROPIC_VERSION,
        'content-type': 'application/json',
        'x-api-key': key,
      },
      method: 'POST',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    })
  } catch (error) {
    process.stderr.write(`session-namer: Anthropic API request failed: ${errorMessage(error)}\n`)
    process.exit(1)
  }

  const body = parseJson(await response.text())
  if (!response.ok) {
    const error = isRecord(body?.error) ? readString(body.error.type) : undefined
    process.stderr.write(`session-namer: Anthropic API returned ${response.status}${error === undefined ? '' : ` ${error}`}\n`)
    process.exit(1)
  }
  if (body?.stop_reason !== 'end_turn') {
    process.stderr.write(`session-namer: Anthropic API stopped with ${JSON.stringify(body?.stop_reason)}\n`)
    process.exit(1)
  }
  const content = Array.isArray(body.content) ? body.content : []
  const text = content.filter(isRecord).find((block) => block.type === 'text')
  const title = readString(parseJson(readString(text?.text) ?? '')?.title)
  if (title === undefined) {
    process.stderr.write('session-namer: Anthropic API returned no title\n')
    process.exit(1)
  }
  process.stdout.write(`${JSON.stringify({ title })}\n`)
}

function applyAgentName(job: Job, name: string): { outcome: string; workspaceId: string } | undefined {
  const agent = job.paseo.agentId === undefined ? resolvePaseoAgent(job.target.id) : readPaseoAgent(job.paseo.agentId)
  if (agent === undefined) return job.paseo.agentId === undefined ? undefined : { outcome: 'agent not found', workspaceId: '' }
  if (!belongsToSession(agent, job.target.id)) return { outcome: FOREIGN_AGENT, workspaceId: '' }
  const outcome = applyPaseoTitle(agent.title, name, (title) => isPromptTitle(title, job), () =>
    runPaseo(['agent', 'update', agent.id, '--name', name]),
  )
  return { outcome, workspaceId: agent.workspaceId }
}

function applyWorkspaceTitle(job: Job, agentWorkspaceId: string | undefined, title: string | undefined): string {
  const workspaceId = job.paseo.workspaceId ?? nonEmpty(agentWorkspaceId)
  if (workspaceId === undefined) return 'no workspace'
  if (title === undefined || !isWorkspaceTitle(title)) return 'no title'
  const current = readWorkspaceTitle(workspaceId)
  if (current === undefined) return 'workspace not found'
  return applyPaseoTitle(current, title, (existing) => isPromptTitle(existing, job), () =>
    runPaseo(['workspace', 'rename', workspaceId, title]),
  )
}

function isPromptTitle(title: string, job: Job): boolean {
  return job.promptTitle !== undefined && title.trim() === job.promptTitle
}

async function waitForAgentRecord(agentId: string): Promise<PaseoAgent | undefined> {
  const deadline = Date.now() + waitMs(process.env.SESSION_NAMING_AGENT_WAIT_MS, AGENT_RECORD_WAIT_MS)
  for (;;) {
    const agent = readPaseoAgent(agentId)
    if (agent !== undefined || Date.now() > deadline) return agent
    await Bun.sleep(250)
  }
}

async function waitForTranscript(target: ProviderTarget): Promise<boolean> {
  if (target.kind !== 'claude') return true
  const deadline = Date.now() + waitMs(process.env.SESSION_NAMING_TRANSCRIPT_WAIT_MS, TRANSCRIPT_WAIT_MS)
  while (!existsSync(target.transcriptPath)) {
    if (Date.now() > deadline) return false
    await Bun.sleep(250)
  }
  return true
}

export function isFirstPrompt(kind: ProviderKind, transcriptPath: string | undefined): boolean {
  if (transcriptPath === undefined || !existsSync(transcriptPath)) return true
  const records = readJsonLines(transcriptPath)
  if (kind === 'claude') return !records.some((record) => record.type === 'assistant')
  return !records.some((record) => {
    const payload = isRecord(record.payload) ? record.payload : undefined
    if (record.type === 'response_item') return payload?.type === 'message' && payload.role === 'assistant'
    if (record.type === 'event_msg') return payload?.type === 'task_complete' || payload?.type === 'agent_message'
    return false
  })
}

function loadConfig(): NamerConfig {
  const path =
    process.env.SESSION_NAMING_CONFIG ??
    join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'agent-harness', 'session-naming.json')
  const file = existsSync(path) ? parseJson(readFileSync(path, 'utf8')) : undefined
  return {
    fallbackModel: readString(file?.fallbackModel) ?? DEFAULT_FALLBACK_MODEL,
    model: readString(file?.model) ?? DEFAULT_MODEL,
    opAccount: readString(file?.opAccount),
    opReference: nonEmpty(process.env.SESSION_NAMING_OP_REF) ?? readString(file?.opReference),
  }
}

function stateRoot(): string {
  return (
    nonEmpty(process.env.SESSION_NAMING_STATE_DIR) ??
    join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'agent-harness', 'session-naming')
  )
}

function pruneJobs(root: string): void {
  const cutoff = Date.now() - JOB_RETENTION_MS
  for (const entry of readdirSync(root)) {
    const path = join(root, entry)
    try {
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true, recursive: true })
    } catch {
      continue
    }
  }
}

function finish(jobDir: string, result: Record<string, unknown>): void {
  log(`result: ${JSON.stringify(result)}`)
  writeFileSync(join(jobDir, 'result.json'), JSON.stringify({ ...result, at: new Date().toISOString() }))
  rmSync(join(jobDir, 'job.json'), { force: true })
}

function notify(message: string): void {
  try {
    Bun.spawnSync(
      [
        'osascript',
        '-e',
        'on run argv',
        '-e',
        'display notification (item 1 of argv) with title (item 2 of argv)',
        '-e',
        'end run',
        message,
        NOTIFICATION_TITLE,
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    )
  } catch {
    return
  }
}

async function runProcess(
  command: string[],
  options: { cwd?: string; env: Record<string, string | undefined>; input: string; timeoutMs: number },
): Promise<{ exitCode: number; stderr: string; stdout: string }> {
  let child: ReturnType<typeof Bun.spawn>
  try {
    child = Bun.spawn(command, {
      cwd: options.cwd,
      env: options.env,
      stderr: 'pipe',
      stdin: new TextEncoder().encode(options.input),
      stdout: 'pipe',
    })
  } catch (error) {
    return { exitCode: 127, stderr: errorMessage(error), stdout: '' }
  }
  const timer = setTimeout(() => child.kill(), options.timeoutMs)
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout as ReadableStream).text(),
    new Response(child.stderr as ReadableStream).text(),
    child.exited,
  ])
  clearTimeout(timer)
  return { exitCode, stderr, stdout }
}

function parseJob(raw: string): Job | undefined {
  const value = parseJson(raw)
  if (value === undefined || !isRecord(value.target) || !isRecord(value.plan)) return undefined
  return value as unknown as Job
}

function wrapPrompt(prompt: string): string {
  return `First user prompt of the session:\n<prompt>\n${prompt.slice(0, PROMPT_LIMIT)}\n</prompt>`
}

function isWorkspaceTitle(value: string): boolean {
  return FEATURE_REGEX.test(value) && [...value].length <= MAX_VISIBLE_LEN
}

function waitMs(raw: string | undefined, fallback: number): number {
  const override = Number(raw)
  return Number.isFinite(override) && override > 0 ? override : fallback
}

function unquote(value: string): string {
  return value.replace(/^(["'])(.*)\1$/, '$2')
}

function parseJson(raw: string): Record<string, unknown> | undefined {
  const value = parseJsonValue(raw.trim())
  return isRecord(value) ? value : undefined
}

function parseJsonValue(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function lastLine(text: string): string {
  return text.trim().split('\n').at(-1)?.slice(0, 200) ?? ''
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function log(message: string): void {
  process.stderr.write(`${new Date().toISOString()} ${message}\n`)
}
