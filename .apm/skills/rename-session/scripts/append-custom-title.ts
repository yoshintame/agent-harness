#!/usr/bin/env bun
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  appendClaudeTitle,
  FEATURE_REGEX,
  findClaudeTranscript,
  findPaseoAgent,
  formatSessionName,
  MAX_VISIBLE_LEN,
  type ProviderSession,
  readClaudeTitle,
  readCodexTitle,
  readPaseoAgentById,
  readWorkspaceTitle,
  renameCodexThread,
  resolveProviderSession,
  runPaseo,
  SessionStatus,
  SLUG_REGEX,
  STATUS_EMOJI,
  stripStatus,
} from './lib/session-name'

interface ParsedArgs {
  feature?: string
  leaves: string[]
  name?: { number?: number; slug: string }
  status: SessionStatus
}

const UNCOMMITTED_GATE = resolve(import.meta.dir, '..', '..', 'session-status', 'scripts', 'session-status.ts')
const GATE_BLOCKING_EXIT = 2
const USAGE =
  'usage: append-custom-title.ts [--status active|paused|done] [--feature kebab-feature] [--leave <abs-path>=<reason>]... [<kebab-slug> [#N]]\n'

if (import.meta.main) await main()

async function main(): Promise<void> {
  const { feature, leaves, name, status } = parseArgs(process.argv.slice(2))
  if (feature !== undefined) validateFeature(feature)
  if (leaves.length > 0 && status !== SessionStatus.Done) die('--leave only applies with --status done')
  const provider = attempt(() => resolveProviderSession(process.env))

  const transcript = provider.kind === 'claude' ? findClaudeTranscript(provider.id, process.cwd()) : undefined
  if (provider.kind === 'claude' && transcript === undefined) {
    die(`CLAUDE_CODE_SESSION_ID=${provider.id} set, but ${provider.id}.jsonl not found under the Claude projects root`)
  }
  const previousTitle = transcript === undefined ? readCodexTitle(provider.id) : readClaudeTitle(transcript)
  const customTitle = composeName(status, name, previousTitle)
  if (status === SessionStatus.Done) runUncommittedGate(provider, leaves)

  if (transcript === undefined) {
    await renameCodexThread(provider.id, customTitle).catch((error: unknown) =>
      die(error instanceof Error ? error.message : String(error)),
    )
  } else {
    appendClaudeTitle(transcript, provider.id, customTitle)
  }

  updatePaseo(provider.id, customTitle, feature)
  process.stdout.write(`${previousTitle ?? '(unnamed)'} → ${customTitle}\n`)
  for (const leave of leaves) process.stdout.write(`left uncommitted: ${leave}\n`)
}

function composeName(
  status: SessionStatus,
  name: ParsedArgs['name'],
  previousTitle: string | undefined,
): string {
  if (name !== undefined) {
    const composed = formatSessionName(status, name.slug, name.number)
    if ([...composed].length > MAX_VISIBLE_LEN) die(`composed name exceeds ${MAX_VISIBLE_LEN} characters: ${JSON.stringify(composed)}`)
    return composed
  }
  if (previousTitle === undefined) die('the session has no name yet; pass <kebab-slug>')
  const rest = stripStatus(previousTitle).trim()
  if (rest.length === 0 || rest.includes('\n')) die(`cannot keep the current name ${JSON.stringify(previousTitle)}; pass <kebab-slug>`)
  const composed = `${STATUS_EMOJI[status]} ${rest}`
  if ([...composed].length > MAX_VISIBLE_LEN) die(`composed name exceeds ${MAX_VISIBLE_LEN} characters: ${JSON.stringify(composed)}`)
  return composed
}

function runUncommittedGate(provider: ProviderSession, leaves: readonly string[]): void {
  if (provider.kind === 'codex') {
    process.stderr.write('rename-session: uncommitted gate reads Claude transcripts only; skipped for Codex\n')
    return
  }
  if (!existsSync(UNCOMMITTED_GATE)) die(`uncommitted gate not found at ${UNCOMMITTED_GATE}`)
  const gate = Bun.spawnSync(
    [process.execPath, UNCOMMITTED_GATE, '--uncommitted', ...leaves.flatMap((leave) => ['--leave', leave]), provider.id],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  const stdout = gate.stdout.toString()
  const stderr = gate.stderr.toString()
  if (gate.exitCode === 0) {
    process.stderr.write(stderr)
    return
  }
  process.stderr.write(stdout)
  process.stderr.write(stderr)
  if (gate.exitCode === GATE_BLOCKING_EXIT) {
    die('refusing done: the session left uncommitted changes or unpushed commits above — commit, discard or push each, or pass --leave <abs-path>=<reason> / commit:<hash>=<reason>')
  }
  die(`uncommitted gate failed with exit ${gate.exitCode}`)
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let status = SessionStatus.Active
  let feature: string | undefined
  const leaves: string[] = []
  const positional: string[] = []

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === undefined) break
    if (arg === '--status') {
      status = parseStatus(argv[++index])
    } else if (arg.startsWith('--status=')) {
      status = parseStatus(arg.slice('--status='.length))
    } else if (arg === '--leave') {
      leaves.push(parseLeave(argv[++index]))
    } else if (arg.startsWith('--leave=')) {
      leaves.push(parseLeave(arg.slice('--leave='.length)))
    } else if (arg === '--feature') {
      feature = parseFeature(argv[++index])
    } else if (arg.startsWith('--feature=')) {
      feature = parseFeature(arg.slice('--feature='.length))
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(USAGE)
      process.exit(0)
    } else if (arg.startsWith('-')) {
      die(`unknown flag ${JSON.stringify(arg)}`)
    } else {
      positional.push(arg)
    }
  }

  return { feature, leaves, name: parseName(positional), status }
}

function parseName(positional: readonly string[]): ParsedArgs['name'] {
  if (positional.length === 0) return undefined
  const words = positional.join(' ').trim().split(/\s+/)
  if (words.length > 2) die(`expected <kebab-slug> [#N], got ${JSON.stringify(positional.join(' '))}`)
  const [slug = '', counter] = words
  if (slug.includes('/')) die('session type prefixes are retired; pass <kebab-slug> [#N] without a type')
  if (!SLUG_REGEX.test(slug)) die('slug must contain 2-5 lowercase English words separated by single hyphens')
  if (counter === undefined) return { slug }
  const match = /^#([1-9][0-9]*)$/.exec(counter)
  const number = match?.[1] === undefined ? Number.NaN : Number(match[1])
  if (!(number >= 2)) die(`continuation number must be #2 or higher, got ${JSON.stringify(counter)}`)
  return { number, slug }
}

function parseStatus(value: unknown): SessionStatus {
  if (value === SessionStatus.Active) return value
  if (value === SessionStatus.Paused) return value
  if (value === SessionStatus.Done) return value
  die(`--status must be active|paused|done, got ${JSON.stringify(value)}`)
}

function parseLeave(value: unknown): string {
  if (typeof value === 'string' && /^[^=]+=\s*\S/.test(value)) return value
  die(`--leave expects <abs-path>=<reason>, got ${JSON.stringify(value)}`)
}

function parseFeature(value: unknown): string {
  if (typeof value === 'string') return value
  die(`--feature requires a value, got ${JSON.stringify(value)}`)
}

function validateFeature(value: string): void {
  if (!FEATURE_REGEX.test(value)) die('feature must be lowercase English kebab-case')
  if ([...value].length > MAX_VISIBLE_LEN) die(`workspace feature length exceeds ${MAX_VISIBLE_LEN}: ${JSON.stringify(value)}`)
}

function updatePaseo(providerId: string, sessionName: string, feature: string | undefined): void {
  try {
    const hintId = process.env.PASEO_AGENT_ID
    const agent = findPaseoAgent(providerId) ?? (hintId === undefined ? undefined : readPaseoAgentById(hintId))
    if (agent === undefined) return

    runPaseo(['agent', 'update', agent.id, '--name', sessionName])
    if (feature === undefined) return
    if (readWorkspaceTitle(agent.workspaceId) !== null) return
    runPaseo(['workspace', 'rename', agent.workspaceId, feature])
  } catch {
    return
  }
}

function attempt<T>(run: () => T): T {
  try {
    return run()
  } catch (error) {
    die(error instanceof Error ? error.message : String(error))
  }
}

function die(message: string): never {
  process.stderr.write(`rename-session: ${message}\n`)
  process.exit(1)
}
