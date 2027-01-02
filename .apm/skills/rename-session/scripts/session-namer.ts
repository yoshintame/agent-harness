#!/usr/bin/env bun
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import {
  applyPaseoTitle,
  belongsToSession,
  claudeConfigDir,
  codexHome,
  FEATURE_REGEX,
  formatSessionName,
  isFreshWorkspace,
  isRecord,
  isStatusName,
  MAX_VISIBLE_LEN,
  namingJobDir,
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
  stripStatus,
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
  apiKeyFile?: string
  fallbackModel: string
  model: string
}

type NamingResult = Record<string, unknown> & { reason?: string; status: 'named' | 'skipped' | 'failed' }

const DEFAULT_MODEL = 'claude-haiku-5-5'
const DEFAULT_FALLBACK_MODEL = 'haiku'
const ANTHROPIC_VERSION = '2026-10-21'
const JOB_MAX_AGE_MS = 15 * 60_000
const JOB_RETENTION_MS = 14 * 24 * 60 * 60_000
const TRANSCRIPT_WAIT_MS = 30_000
const AGENT_RECORD_WAIT_MS = 10_000
const VERIFY_WAIT_MS = 3_000
const FOREIGN_AGENT = 'agent belongs to another session'
const NAMED_MEANWHILE = 'session was named meanwhile'
const NO_PERSISTENCE_FLAG = '--no-session-persistence'
const ANCESTOR_DEPTH = 8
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
  process.stderr.write('usage: session-namer.ts prepare [--spawn] < hook-input.json | run <job-dir>\n')
  process.exit(2)
}

export function prepare(rawInput: string): string | undefined {
  if (nonEmpty(process.env.AGENT_HARNESS_CHILD) !== undefined) return
  const input = parseJson(rawInput)
  if (input === undefined) return
  const sessionId = readString(input.session_id)
  if (sessionId === undefined || sessionId.length === 0) return
  const kind: ProviderKind = 'turn_id' in input ? 'codex' : 'claude'
  if (kind === 'codex' && 'transcript_path' in input && input.transcript_path === null) return
  const cwd = readString(input.cwd) ?? process.cwd()
  const prompt = readString(input.prompt) ?? ''
  const target = providerTarget({ id: sessionId, kind }, cwd, readString(input.transcript_path))

  if (readProviderTitle(target) !== undefined) return
  if (!isFirstPrompt(kind, target.kind === 'claude' ? target.transcriptPath : readString(input.transcript_path))) return
  if (kind === 'claude' && !prompt.includes(NO_PERSISTENCE_FLAG) && launchedWithoutPersistence()) return

  const { agent, missingAgentId } = inspectPaseoAgent(sessionId)
  if (agent?.child === true) return
  const workspaceId = agent?.workspaceId ?? nonEmpty(process.env.PASEO_WORKSPACE_ID)
  const awaitAgentId = agent === undefined ? missingAgentId : undefined
  if (awaitAgentId !== undefined && workspaceId === undefined) return
  const promptTitle = promptDerivedTitle(prompt)
  const plan = planName(prompt, agent?.title, promptTitle, `${kind}:${sessionId}`)
  if (plan === undefined) return

  const jobDir = namingJobDir(target)
  mkdirSync(dirname(jobDir), { recursive: true })
  pruneJobs(dirname(jobDir))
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

function launchedWithoutPersistence(): boolean {
  let pid = process.ppid
  for (let depth = 0; depth < ANCESTOR_DEPTH && pid > 1; depth++) {
    let output: string
    try {
      const result = Bun.spawnSync(['ps', '-o', 'ppid=,args=', '-p', String(pid)], { stdout: 'pipe', stderr: 'ignore' })
      if (!result.success) return false
      output = result.stdout.toString().trim()
    } catch {
      return false
    }
    const match = /^(\d+)\s+(.*)$/s.exec(output)
    if (match === null) return false
    const args = (match[2] ?? '').split(/\s+/)
    if (args.slice(0, 2).some((arg) => basename(arg) === 'claude')) {
      return args.includes(NO_PERSISTENCE_FLAG) && (args.includes('-p') || args.includes('--print'))
    }
    pid = Number(match[1])
  }
  return false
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
  const job = parseJob(readFileSync(jobPath, 'utf8'))
  let result: NamingResult
  try {
    result = job === undefined ? { status: 'failed', reason: 'invalid job file' } : await nameJob(job)
  } catch (error) {
    result = { status: 'failed', reason: errorMessage(error) }
  }
  if (result.status === 'failed' && job !== undefined && currentTitle(job.target) !== undefined) {
    result = { status: 'skipped', reason: NAMED_MEANWHILE, failure: result.reason }
  }
  finish(jobDir, { ...result, promptTitle: job?.promptTitle })
  if (result.status === 'failed') notify(`Session naming failed: ${result.reason}. Details: ${join(jobDir, 'result.json')}`)
}

async function nameJob(job: Job): Promise<NamingResult> {
  if (Date.now() - job.createdAt > JOB_MAX_AGE_MS) return { status: 'skipped', reason: 'stale job' }
  if (job.paseo.awaitAgentId !== undefined) {
    const agent = await waitForAgentRecord(job.paseo.awaitAgentId)
    if (agent === undefined) return { status: 'skipped', reason: 'paseo agent record missing' }
    if (agent.child) return { status: 'skipped', reason: 'paseo child agent' }
    if (!belongsToSession(agent, job.target.id)) return { status: 'skipped', reason: FOREIGN_AGENT }
    job.paseo.agentId = agent.id
    job.paseo.workspaceId ??= nonEmpty(agent.workspaceId)
  }

  const { name, workspaceTitle, ...origin } = await resolveName(job)
  if (Date.now() - job.createdAt > JOB_MAX_AGE_MS) return { status: 'skipped', reason: 'late reply', ...origin }

  const target = await waitForSession(job.target)
  if (target === undefined) {
    const foreign = job.target.kind === 'claude' && existsSync(job.target.transcriptPath)
    throw new Error(foreign ? 'the transcript belongs to another session' : 'the session transcript did not appear')
  }
  if (readProviderTitle(target) !== undefined) return { status: 'skipped', reason: NAMED_MEANWHILE, ...origin }
  await writeProviderTitle(target, name)
  if (!(await confirmTitle(target, name))) throw new Error(`${JSON.stringify(name)} was written but is not in the session`)

  const agent = applyAgentName(job, name)
  const workspace = agent?.outcome === FOREIGN_AGENT ? 'skipped' : applyWorkspaceTitle(job, agent, workspaceTitle)
  return { status: 'named', name, ...origin, agent: agent?.outcome, workspace }
}

async function resolveName(job: Job): Promise<{ apiError?: string; name: string; source: string; workspaceTitle?: string }> {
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
    return { name: formatSessionName(SessionStatus.Active, slug), source: 'fallback', workspaceTitle: slug, apiError }
  } catch (error) {
    throw new Error(`API (${apiError}) and claude -p fallback (${errorMessage(error)})`)
  }
}

function readApiKey(path: string | undefined): string {
  if (path === undefined) throw new Error('no API key file configured')
  const key = readFileSync(path, 'utf8').trim()
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Error(`API key file ${path} does not hold a single-line key`)
  return key
}

async function nameWithApi(prompt: string, config: NamerConfig): Promise<string> {
  const key = readApiKey(config.apiKeyFile)
  const base = (process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, '')
  let response: Response
  let text: string
  try {
    response = await fetch(`${base}/v1/messages`, {
      body: JSON.stringify({
        max_tokens: 1024,
        messages: [{ role: 'user', content: wrapPrompt(prompt) }],
        model: config.model,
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
    text = await response.text()
  } catch (error) {
    throw new Error(`Anthropic API request failed: ${errorMessage(error)}`)
  }

  const body = parseJson(text)
  if (!response.ok) {
    const error = isRecord(body?.error) ? readString(body.error.type) : undefined
    throw new Error(`Anthropic API returned ${response.status}${error === undefined ? '' : ` ${error}`}`)
  }
  if (body?.stop_reason !== 'end_turn') throw new Error(`Anthropic API stopped with ${JSON.stringify(body?.stop_reason)}`)
  const content = Array.isArray(body.content) ? body.content : []
  const block = content.filter(isRecord).find((candidate) => candidate.type === 'text')
  const title = readString(parseJson(readString(block?.text) ?? '')?.title)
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
      NO_PERSISTENCE_FLAG,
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

async function waitForSession(target: ProviderTarget): Promise<ProviderTarget | undefined> {
  const deadline = Date.now() + waitMs(process.env.SESSION_NAMING_TRANSCRIPT_WAIT_MS, TRANSCRIPT_WAIT_MS)
  for (;;) {
    const found = findSession(target)
    if (found !== undefined || Date.now() > deadline) return found
    await Bun.sleep(250)
  }
}

function findSession(target: ProviderTarget): ProviderTarget | undefined {
  if (target.kind === 'codex') {
    return globFiles(join(codexHome(), 'sessions'), `*/*/*/rollout-*-${target.id}.jsonl`).length > 0 ? target : undefined
  }
  const transcriptPath = [target.transcriptPath, ...globFiles(join(claudeConfigDir(), 'projects'), `*/${target.id}.jsonl`)].find(
    (path) => existsSync(path) && readJsonLines(path).some((record) => record.sessionId === target.id),
  )
  return transcriptPath === undefined ? undefined : { ...target, transcriptPath }
}

function globFiles(cwd: string, pattern: string): string[] {
  return existsSync(cwd) ? [...new Bun.Glob(pattern).scanSync({ absolute: true, cwd })] : []
}

function currentTitle(target: ProviderTarget): string | undefined {
  const found = findSession(target)
  return found === undefined ? undefined : readProviderTitle(found)
}

async function confirmTitle(target: ProviderTarget, name: string): Promise<boolean> {
  const deadline = Date.now() + VERIFY_WAIT_MS
  while (readProviderTitle(target) !== name) {
    if (Date.now() > deadline) return false
    await Bun.sleep(100)
  }
  return true
}

function applyAgentName(job: Job, name: string): { id?: string; outcome: string; workspaceId: string } | undefined {
  const agent = job.paseo.agentId === undefined ? resolvePaseoAgent(job.target.id) : readPaseoAgent(job.paseo.agentId)
  if (agent === undefined) return job.paseo.agentId === undefined ? undefined : { outcome: 'agent not found', workspaceId: '' }
  if (!belongsToSession(agent, job.target.id)) return { outcome: FOREIGN_AGENT, workspaceId: '' }
  const outcome = applyPaseoTitle(agent.title, name, job.promptTitle, () =>
    runPaseo(['agent', 'update', agent.id, '--name', name]),
  )
  return { id: agent.id, outcome, workspaceId: agent.workspaceId }
}

function applyWorkspaceTitle(job: Job, agent: { id?: string; workspaceId: string } | undefined, title: string | undefined): string {
  const workspaceId = job.paseo.workspaceId ?? nonEmpty(agent?.workspaceId)
  if (workspaceId === undefined) return 'no workspace'
  if (title === undefined || !isWorkspaceTitle(title)) return 'no title'
  const current = readWorkspaceTitle(workspaceId)
  if (current === undefined) return 'workspace not found'
  const generated =
    agent?.id !== undefined &&
    !FEATURE_REGEX.test(stripStatus(current)) &&
    isFreshWorkspace(workspaceId, agent.id, job.createdAt)
  return applyPaseoTitle(generated ? '' : current, title, job.promptTitle, () =>
    runPaseo(['workspace', 'rename', workspaceId, title]),
  )
}

async function waitForAgentRecord(agentId: string): Promise<PaseoAgent | undefined> {
  const deadline = Date.now() + waitMs(process.env.SESSION_NAMING_AGENT_WAIT_MS, AGENT_RECORD_WAIT_MS)
  for (;;) {
    const agent = readPaseoAgent(agentId)
    if (agent !== undefined || Date.now() > deadline) return agent
    await Bun.sleep(250)
  }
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
    apiKeyFile: nonEmpty(readString(file?.apiKeyFile)),
    fallbackModel: readString(file?.fallbackModel) ?? DEFAULT_FALLBACK_MODEL,
    model: readString(file?.model) ?? DEFAULT_MODEL,
  }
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
