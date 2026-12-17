import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { type TranscriptSpec, writeTranscript } from '../fixtures'
import type { PaseoLayout } from './harness'

const CODEX_TEMPLATE = readFileSync(join(import.meta.dir, 'fixtures', 'codex-rollout.template.jsonl'), 'utf8')

export function newSessionId(): string {
  return randomUUID()
}

export function writeClaudeSession(layout: PaseoLayout, spec: TranscriptSpec): string {
  return writeTranscript({ claudeProjects: layout.claudeProjects, codexHome: layout.codexHome }, spec)
}

export interface CodexSessionSpec {
  sessionId: string
  cwd: string
  title?: string
}

export function writeCodexSession(layout: PaseoLayout, { sessionId, cwd, title }: CodexSessionSpec): string {
  const dir = join(layout.codexHome, 'sessions', '2026', '12', '14')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `rollout-2026-12-14T09-36-50-${sessionId}.jsonl`)
  const escapedCwd = JSON.stringify(cwd).slice(1, -1)
  writeFileSync(file, CODEX_TEMPLATE.replaceAll('{{SESSION_ID}}', sessionId).replaceAll('{{CWD}}', escapedCwd))
  if (title !== undefined) appendFileSync(join(layout.codexHome, 'session_index.jsonl'), `${JSON.stringify({ id: sessionId, thread_name: title, updated_at: '2026-12-14T09:36:57.177Z' })}\n`)

  return file
}

export function makeDir(layout: PaseoLayout, ...segments: string[]): string {
  const path = join(layout.work, ...segments)
  mkdirSync(path, { recursive: true })

  return path
}

export function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()
}

export function makeRepo(layout: PaseoLayout, name: string): string {
  const repo = makeDir(layout, name)
  git(repo, ['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'README.md'), `# ${name}\n`)
  git(repo, ['add', 'README.md'])
  git(repo, ['commit', '-q', '-m', 'initial'])

  return repo
}

export interface AddWorktreeInput {
  repo: string
  path: string
  branch: string
}

export function addWorktree({ repo, path, branch }: AddWorktreeInput): string {
  git(repo, ['worktree', 'add', '-q', '-b', branch, path])

  return path
}
