import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export enum SessionStatus {
  Active = 'active',
  Done = 'done',
  Paused = 'paused',
}

export type ProviderKind = 'claude' | 'codex'

export interface ProviderSession {
  id: string
  kind: ProviderKind
}

export interface ParsedSessionName {
  number?: number
  slug: string
  status: SessionStatus
}

export interface PaseoAgent {
  child: boolean
  id: string
  title?: string
  workspaceId: string
}

export const STATUS_EMOJI = {
  [SessionStatus.Active]: '🔴',
  [SessionStatus.Paused]: '🟡',
  [SessionStatus.Done]: '🟢',
} as const satisfies Record<SessionStatus, string>

export const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+){1,4}$/
export const FEATURE_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const MAX_VISIBLE_LEN = 80
const NAME_REGEX = /^(🔴|🟡|🟢) ([a-z0-9]+(?:-[a-z0-9]+){1,4})(?: #([1-9][0-9]*))?$/u
const LEGACY_NAME_REGEX = /^(🔴|🟡|🟢) [a-z0-9-]+\/[a-z0-9-]+$/u
const STATUS_PREFIX_REGEX = /^(🔴|🟡|🟢) /u
const PASEO_PARENT_LABEL = 'paseo.parent-agent-id'
const PASEO_PROMPT_TITLE_LIMIT = 60
const CODEX_RENAME_TIMEOUT_MS = 10_000

export function statusFromEmoji(emoji: string): SessionStatus | undefined {
  return Object.values(SessionStatus).find((status) => STATUS_EMOJI[status] === emoji)
}

export function parseSessionName(name: string): ParsedSessionName | undefined {
  const match = NAME_REGEX.exec(name)
  if (match === null) return undefined
  const [, emoji = '', slug = '', rawNumber] = match
  const status = statusFromEmoji(emoji)
  if (status === undefined) return undefined
  if (rawNumber === undefined) return { slug, status }
  const number = Number(rawNumber)
  if (number < 2) return undefined
  return { number, slug, status }
}

export function formatSessionName(status: SessionStatus, slug: string, number?: number): string {
  return `${STATUS_EMOJI[status]} ${slug}${number === undefined ? '' : ` #${number}`}`
}

export function isStatusName(name: string): boolean {
  return parseSessionName(name) !== undefined || LEGACY_NAME_REGEX.test(name)
}

export function promptDerivedTitle(prompt: string): string | undefined {
  const line = prompt
    .trim()
    .split(/\r?\n/)
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.length > 0)
  if (line === undefined) return undefined
  const clamped = line.replace(/\s+/g, ' ').trim().slice(0, PASEO_PROMPT_TITLE_LIMIT).trim()
  return clamped.length > 0 ? clamped : undefined
}

export function stripStatus(name: string): string {
  return name.replace(STATUS_PREFIX_REGEX, '')
}

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return nonEmpty(env.CLAUDE_CONFIG_DIR) ?? join(homedir(), '.claude')
}

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return nonEmpty(env.CODEX_HOME) ?? join(homedir(), '.codex')
}

export function paseoHome(env: NodeJS.ProcessEnv = process.env): string {
  return nonEmpty(env.PASEO_HOME) ?? join(homedir(), '.paseo')
}

export function resolveProviderSession(env: NodeJS.ProcessEnv): ProviderSession {
  const codexId = env.CODEX_THREAD_ID
  const claudeId = env.CLAUDE_CODE_SESSION_ID

  if (codexId !== undefined && claudeId !== undefined) {
    throw new Error('both CODEX_THREAD_ID and CLAUDE_CODE_SESSION_ID are set; refusing ambiguous rename')
  }
  if (codexId !== undefined) return { id: codexId, kind: 'codex' }
  if (claudeId !== undefined) return { id: claudeId, kind: 'claude' }
  throw new Error('neither CODEX_THREAD_ID nor CLAUDE_CODE_SESSION_ID is set')
}

export function findClaudeTranscript(sessionId: string, cwd: string): string | undefined {
  const projectsRoot = join(claudeConfigDir(), 'projects')
  if (!existsSync(projectsRoot)) return undefined

  const direct = join(projectsRoot, cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`)
  if (existsSync(direct)) return direct

  for (const project of readdirSync(projectsRoot)) {
    const candidate = join(projectsRoot, project, `${sessionId}.jsonl`)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

export function readClaudeTitle(transcriptPath: string): string | undefined {
  if (!existsSync(transcriptPath)) return undefined
  let title: string | undefined
  for (const record of readJsonLines(transcriptPath)) {
    if (record.type === 'custom-title' && typeof record.customTitle === 'string') {
      title = record.customTitle
    }
  }
  return title
}

export function appendClaudeTitle(transcriptPath: string, sessionId: string, title: string): void {
  const line = `${JSON.stringify({ type: 'custom-title', sessionId, customTitle: title })}\n`
  const file = openSync(transcriptPath, 'a')
  try {
    writeSync(file, line)
  } finally {
    closeSync(file)
  }
}

export function readCodexTitle(threadId: string): string | undefined {
  const index = join(codexHome(), 'session_index.jsonl')
  if (!existsSync(index)) return undefined
  let title: string | undefined
  for (const record of readJsonLines(index)) {
    if (record.id === threadId && typeof record.thread_name === 'string' && record.thread_name.length > 0) {
      title = record.thread_name
    }
  }
  return title
}

export function readProviderTitle(provider: ProviderSession, transcriptPath?: string): string | undefined {
  if (provider.kind === 'codex') return readCodexTitle(provider.id)
  return transcriptPath === undefined ? undefined : readClaudeTitle(transcriptPath)
}

export function renameCodexThread(threadId: string, name: string): Promise<void> {
  const child = spawn('codex', ['app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: child.stdout })
  let stderr = ''

  return new Promise((resolve, reject) => {
    let settled = false
    const timeout = setTimeout(
      () => fail('Codex App Server timed out during thread/name/set'),
      CODEX_RENAME_TIMEOUT_MS,
    )

    function fail(message: string): void {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      child.kill()
      reject(new Error(message))
    }

    function succeed(): void {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      child.stdin.end()
      resolve()
    }

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    child.once('error', (error) => fail(`Codex App Server failed: ${error.message}`))
    child.once('exit', (code) => {
      const detail = stderr.trim()
      fail(
        `Codex App Server exited with ${code ?? 'unknown status'} before thread/name/set completed${detail.length === 0 ? '' : `: ${detail}`}`,
      )
    })
    lines.on('line', (line) => {
      const response = parseRecord(line)
      if (response === undefined) {
        fail(`Codex App Server returned invalid JSON: ${JSON.stringify(line)}`)
        return
      }
      if (response.id === 1) {
        if ('error' in response) return fail(`Codex App Server initialize failed: ${formatError(response.error)}`)
        if (!('result' in response)) return fail('Codex App Server returned an invalid initialize response')
        child.stdin.write(`${JSON.stringify({ id: 2, method: 'thread/name/set', params: { threadId, name } })}\n`)
      }
      if (response.id === 2) {
        if ('error' in response) return fail(`Codex App Server thread/name/set failed: ${formatError(response.error)}`)
        if (!('result' in response)) return fail('Codex App Server returned an invalid thread/name/set response')
        succeed()
      }
    })

    child.stdin.write(
      `${JSON.stringify({
        id: 1,
        method: 'initialize',
        params: {
          capabilities: { experimentalApi: true },
          clientInfo: { name: 'rename-session', version: '0.1.0' },
        },
      })}\n`,
    )
  })
}

export function findPaseoAgent(providerId: string): PaseoAgent | undefined {
  const agentsRoot = join(paseoHome(), 'agents')
  if (!existsSync(agentsRoot)) return undefined

  const matches = walkJsonFiles(agentsRoot)
    .map((path) => readPaseoAgentFile(path))
    .filter((agent): agent is PaseoAgent & { providerId?: string } => agent?.providerId === providerId)
  if (matches.length !== 1) return undefined
  const [match] = matches
  if (match === undefined) return undefined
  const { providerId: _, ...agent } = match
  return agent
}

export function readPaseoAgentById(agentId: string): PaseoAgent | undefined {
  const agentsRoot = join(paseoHome(), 'agents')
  if (!existsSync(agentsRoot)) return undefined
  for (const path of walkJsonFiles(agentsRoot)) {
    const agent = readPaseoAgentFile(path)
    if (agent?.id !== agentId) continue
    const { providerId: _, ...found } = agent
    return found
  }
  return undefined
}

export function readWorkspaceTitle(workspaceId: string): string | null | undefined {
  const path = join(paseoHome(), 'projects', 'workspaces.json')
  if (!existsSync(path)) return undefined
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(value)) return undefined
    const workspace = value.find((candidate) => isRecord(candidate) && candidate.workspaceId === workspaceId)
    if (!isRecord(workspace)) return undefined
    const title = workspace.title
    if (title === null || title === '') return null
    return typeof title === 'string' ? title : undefined
  } catch {
    return undefined
  }
}

export function runPaseo(args: string[]): boolean {
  return Bun.spawnSync(['paseo', ...args], { stdout: 'ignore', stderr: 'ignore' }).success
}

export function readJsonLines(path: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.length === 0) continue
    const record = parseRecord(line)
    if (record !== undefined) records.push(record)
  }
  return records
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function readPaseoAgentFile(path: string): (PaseoAgent & { providerId?: string }) | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isRecord(value)) return undefined

    const persistence = isRecord(value.persistence) ? value.persistence : undefined
    const runtimeInfo = isRecord(value.runtimeInfo) ? value.runtimeInfo : undefined
    const providerId = readString(persistence?.nativeHandle) ?? readString(runtimeInfo?.sessionId)
    const id = readString(value.id)
    const workspaceId = readString(value.workspaceId)
    if (id === undefined || workspaceId === undefined) return undefined
    const labels = isRecord(value.labels) ? value.labels : {}
    const child = value.internal === true || PASEO_PARENT_LABEL in labels
    return { child, id, providerId, title: readString(value.title), workspaceId }
  } catch {
    return undefined
  }
}

function walkJsonFiles(root: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) files.push(...walkJsonFiles(path))
    else if (entry.isFile() && entry.name.endsWith('.json')) files.push(path)
  }
  return files
}

function parseRecord(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

function formatError(value: unknown): string {
  if (isRecord(value) && typeof value.message === 'string') return value.message
  return JSON.stringify(value)
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.length === 0 ? undefined : value
}
