#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

interface HookInput {
  hook_event_name?: string
  source?: string
  cwd?: string
  transcript_path?: string
  agent_id?: string
}

interface Layer {
  name: string
  path: string
}

const PROMPTS = join(import.meta.dir, '../prompts')
const LOCAL = join(homedir(), '.config/agent-harness')
const ROLES: Record<string, string> = { '': 'main', executor: 'executor', reviewer: 'reviewer' }
const FOLDER_FILES = ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/AGENTS.md']

const client = process.argv[2]
const child = process.env.AGENT_HARNESS_CHILD ?? ''
const input = readInput(await Bun.stdin.text())
const isSubagent = input.hook_event_name === 'SubagentStart' || Boolean(input.agent_id)

const history = (!isSubagent && attempt(() => readHistory(input))) || ''
const texts = new Map<string, string>()
for (const { name, path } of findLayers(input.cwd || '/')) {
  const text = readText(path)
  if (text && !history.includes(mark(name)) && ![...texts.values()].includes(text)) texts.set(name, text)
}
if (texts.size) {
  const additionalContext = [...texts].map(([name, text]) => `${mark(name)}\n\n${text}`).join('\n\n')
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext } }))
}

function readInput(text: string): HookInput {
  const parsed = attempt(() => JSON.parse(text) as HookInput) ?? {}
  const isStart = parsed.hook_event_name === 'SessionStart' && ['startup', 'resume', 'clear', 'compact', 'fork'].includes(parsed.source ?? '')
  const isClaudeSubagent = parsed.hook_event_name === 'SubagentStart' && client === 'claude'
  const isUnwrittenClaudeFork = client === 'claude' && parsed.source === 'fork' && !existsSync(parsed.transcript_path ?? '')
  if ((!isStart && !isClaudeSubagent) || isUnwrittenClaudeFork) process.exit(0)
  return parsed
}

function findLayers(cwd: string): Layer[] {
  const sphere = attempt(() => findSphere(cwd))
  const spheres = sphere ? [PROMPTS, LOCAL].map((root) => ({ name: `spheres/${sphere}`, path: join(root, `spheres/${sphere}.md`) })) : []
  if (isSubagent) return spheres

  const role = client === 'codex' && ROLES[child]
  const inPaseo = process.env.PASEO_AGENT_ID && (client === 'codex' || !child)
  return [
    ...(role ? [{ name: `roles/${role}`, path: join(PROMPTS, `roles/${role}.md`) }] : []),
    ...spheres,
    ...(inPaseo ? [{ name: 'env/paseo', path: join(PROMPTS, 'env/paseo.md') }] : []),
    ...((client === 'codex' && attempt(() => findFolderFiles(cwd))) || []),
  ]
}

function findSphere(cwd: string): string | undefined {
  const commonDir = git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  if (!commonDir) return undefined
  const urls = git(cwd, 'config', '--get-regexp', '^remote\\..*\\.url$').split('\n').map((line) => toRepoPath(line.split(' ')[1] ?? ''))
  const rules = (attempt(() => readdirSync(join(LOCAL, 'projects'))) ?? [])
    .filter((name) => name.endsWith('.toml'))
    .sort()
    .map((name) => readToml(join(LOCAL, 'projects', name)))
    .filter(({ remote }) => typeof remote === 'string' && urls.some((url) => new Bun.Glob(toRepoPath(remote)).match(url)))
  const own = readToml(join(dirname(commonDir), '.agents/project.toml'))
  const sphere = [own, ...rules].map((rule) => rule.sphere).find(Boolean)
  return typeof sphere === 'string' && /^[\w-]+$/.test(sphere) ? sphere : undefined
}

function findFolderFiles(cwd: string): Layer[] {
  const home = realpathSync(homedir())
  const folders: string[] = []
  let folder = dirname(git(cwd, 'rev-parse', '--show-toplevel') || (attempt(() => realpathSync(cwd)) ?? '/'))
  while (folder !== home && folder !== dirname(folder)) {
    folders.unshift(folder)
    folder = dirname(folder)
  }
  return folders.flatMap((path) => FOLDER_FILES.map((file) => join(path, file))).map((path) => ({ name: path, path }))
}

function readHistory({ source, transcript_path }: HookInput): string {
  const isNew = source === 'startup' || source === 'clear' || (client === 'claude' && source === 'compact')
  const lines = isNew ? [] : readTranscript(transcript_path ?? '')
  const compaction = lines.findLastIndex((line) => line.includes('"type":"compacted"') || line.includes('"subtype":"compact_boundary"'))
  return lines.slice(compaction + 1).filter((line) => /"<!-- agent-harness:[^"]+? -->\\n/.test(line)).join('\n')
}

function readTranscript(path: string): string[] {
  const file = readFileSync(path)
  const lines = (path.endsWith('.zst') ? Bun.zstdDecompressSync(file) : file).toString().split('\n')
  const { ordinal, payload } = attempt(() => JSON.parse(lines[0] ?? '')) ?? {}
  if (!payload?.forked_from_id) return lines

  const sessions = new Bun.Glob(`{sessions,archived_sessions}/**/rollout-*-${payload.forked_from_id}.jsonl{,.zst}`)
  const [parent] = sessions.scanSync({ cwd: path.split('/sessions/')[0], absolute: true })
  return parent ? [...readTranscript(parent).slice(0, ordinal), ...lines] : lines
}

function mark(name: string): string {
  return `<!-- agent-harness:${name} -->`
}

function toRepoPath(url: string): string {
  return url.replace(/^\w+:\/\//, '').replace(/^[^@/]+@/, '').replace(':', '/').replace(/\.git$/, '')
}

function readToml(path: string): Record<string, unknown> {
  return attempt(() => Bun.TOML.parse(readFileSync(path, 'utf8')) as Record<string, unknown>) ?? {}
}

function readText(path: string): string | undefined {
  return existsSync(path) ? attempt(() => readFileSync(path, 'utf8').trimEnd()) : undefined
}

function git(cwd: string, ...args: string[]): string {
  const { exitCode, stdout } = Bun.spawnSync(['git', '-C', cwd, ...args], { stderr: 'ignore' })
  return exitCode === 0 ? stdout.toString().trimEnd() : ''
}

function attempt<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}
