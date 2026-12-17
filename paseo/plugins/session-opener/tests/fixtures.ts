import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Provider } from '../shared/contracts'
import type { SessionRoots } from '../server/session-index'
import { type AgentEntry, type Directory, type ProjectEntry, type ProviderSession, type Target, TargetKind, type WorkspaceEntry } from '../server/session-target'

export const CODEX_ID = '01a236a8-bdb0-7891-824a-ba5b02cea267'
export const CLAUDE_ID = '7c1f0a52-3b8e-4d2a-9f61-0e4b2c8d9a17'

export function scratchDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function dir(path: string): Directory {
  return { path, canonical: path }
}

export function agent(overrides: Partial<AgentEntry> = {}): AgentEntry {
  return {
    id: 'e0f3a3f2-8080-4b1b-a012-58ce01525f14',
    title: '🔴 impl/harness-flake-implementation',
    provider: 'claude',
    cwd: '/work/agent-skills',
    sessionId: '34935557-955a-45f1-bf19-35536532a5b1',
    archived: false,
    hidden: false,
    workspaceId: 'wks_2ca6a530c77b79c8',
    workspaceArchived: false,
    workspaceName: 'Harness flake',
    branch: 'main',
    mainRepoRoot: null,
    worktreeRoot: null,
    projectName: 'agent-skills',
    createdAt: '2026-12-13T15:00:00.000Z',
    updatedAt: '2026-12-13T15:12:25.981Z',
    ...overrides,
  }
}

export function workspace(overrides: Partial<WorkspaceEntry> = {}): WorkspaceEntry {
  return {
    id: 'wks_2ca6a530c77b79c8',
    name: 'Harness flake',
    directory: dir('/work/agent-skills'),
    background: false,
    projectId: 'prj_7305c8ad5d2cdd89',
    projectName: 'agent-skills',
    branch: 'main',
    mainRepoRoot: null,
    worktreeRoot: null,
    updatedAt: '2026-12-13T15:12:25.979Z',
    ...overrides,
  }
}

export const project: ProjectEntry = { id: 'prj_eb1a7c98fefeb7c3', name: 'agent-harness', root: dir('/work/agent-harness') }

export function codexSession(overrides: Partial<ProviderSession> = {}): ProviderSession {
  return { provider: Provider.Codex, sessionId: CODEX_ID, title: 'Guardian review', updatedAt: '2026-12-02T10:07:20.121Z', cwds: [dir('/work/repo')], ...overrides }
}

export function claudeSession(overrides: Partial<ProviderSession> = {}): ProviderSession {
  return { provider: Provider.Claude, sessionId: CLAUDE_ID, title: null, updatedAt: '2026-12-01T10:00:00.000Z', cwds: [dir('/work/repo')], ...overrides }
}

export function agentTarget(overrides: Partial<AgentEntry> = {}): Target {
  return { kind: TargetKind.Agent, agent: agent(overrides) }
}

export function workspaceTarget(overrides: Partial<WorkspaceEntry> = {}): Target {
  return { kind: TargetKind.Workspace, workspace: workspace(overrides) }
}

export function sessionTarget(session: ProviderSession): Target {
  return { kind: TargetKind.Session, session }
}

export interface TranscriptSpec {
  sessionId: string
  cwd: string | null
  title?: string
  titles?: string[]
  aiTitles?: string[]
  projectDir?: string
  leadingPadding?: number
  leadingRows?: number
}

export interface RolloutSpec {
  sessionId: string
  firstLine: object | null
  laterLines?: object[]
  title?: string
}

export interface SessionFiles {
  claude?: TranscriptSpec[]
  codex?: RolloutSpec[]
}

export function writeSessionRoots(root: string, { claude = [], codex = [] }: SessionFiles): SessionRoots {
  const roots = { claudeProjects: join(root, 'claude-projects'), codexHome: join(root, 'codex') }
  mkdirSync(roots.claudeProjects, { recursive: true })
  mkdirSync(join(roots.codexHome, 'sessions', '2026', '12', '02'), { recursive: true })

  for (const spec of claude) writeTranscript(roots, spec)

  const index = codex.flatMap(({ sessionId, title }) => (title ? [JSON.stringify({ id: sessionId, thread_name: title, updated_at: '2026-12-02T10:07:20.121Z' })] : []))
  writeFileSync(join(roots.codexHome, 'session_index.jsonl'), index.join('\n'))
  for (const { sessionId, firstLine, laterLines = [] } of codex) {
    if (firstLine === null) continue
    const rows = [firstLine, ...laterLines].map((row) => JSON.stringify(row))
    writeFileSync(join(roots.codexHome, 'sessions', '2026', '12', '02', `rollout-2026-12-02T10-07-20-${sessionId}.jsonl`), `${rows.join('\n')}\n`)
  }

  return roots
}

export function writeTranscript(roots: SessionRoots, { sessionId, cwd, title, titles = title ? [title] : [], aiTitles = [], projectDir, leadingPadding = 0, leadingRows = 0 }: TranscriptSpec): string {
  const projectPath = join(roots.claudeProjects, projectDir ?? (cwd ?? '/unknown').replaceAll(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(projectPath, { recursive: true })
  const rows = [
    { type: 'permission-mode', permissionMode: 'default', sessionId, ...(leadingPadding > 0 ? { padding: 'x'.repeat(leadingPadding) } : {}) },
    ...Array.from({ length: leadingRows }, (_, index) => ({ type: 'file-history-snapshot', messageId: `m${index}`, snapshot: { padding: 'y'.repeat(1000) } })),
    { parentUuid: null, ...(cwd === null ? {} : { cwd }), sessionId, type: 'user', message: { role: 'user', content: 'hi' } },
    ...titles.map((customTitle) => ({ type: 'custom-title', customTitle, sessionId })),
    ...aiTitles.map((aiTitle) => ({ type: 'ai-title', aiTitle, sessionId })),
  ]
  const file = join(projectPath, `${sessionId}.jsonl`)
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`)

  return file
}

export function sessionMeta(cwd: string, padding = ''): object {
  return { timestamp: '2026-12-02T10:07:20.121Z', type: 'session_meta', payload: { id: CODEX_ID, cwd, instructions: padding } }
}
