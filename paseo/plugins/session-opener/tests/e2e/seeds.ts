import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { match } from 'ts-pattern'

import { PlacementChoiceKind, Provider } from '../../shared/contracts'
import type { IsolatedPaseo } from './harness'
import { addWorktree, git, makeDir, makeRepo, newSessionId, writeClaudeSession, writeCodexSession } from './session-fixtures'
import { createDirectoryWorkspace, directoryFactsOf, importSession, openDirectory } from './suite'

export interface SeedInput {
  paseo: IsolatedPaseo
  tag: string
}

export interface ImportedSession {
  sessionId: string
  agentId: string
}

export interface LiveAgentsSeed {
  dir: string
  workspaceId: string
  claude: ImportedSession
  codex: ImportedSession
}

export async function seedLiveAgents({ paseo, tag }: SeedInput): Promise<LiveAgentsSeed> {
  const dir = makeDir(paseo.layout, `${tag}-repo`)
  const claudeId = newSessionId()
  const codexId = newSessionId()
  writeClaudeSession(paseo.layout, { sessionId: claudeId, cwd: dir, title: `${tag} claude live` })
  writeCodexSession(paseo.layout, { sessionId: codexId, cwd: dir, title: `${tag} codex live` })
  const { workspaceId } = await openDirectory(paseo, dir)
  const placement = { kind: PlacementChoiceKind.Workspace, workspaceId } as const
  const claude = await importSession({ paseo, provider: Provider.Claude, sessionId: claudeId, placement })
  const codex = await importSession({ paseo, provider: Provider.Codex, sessionId: codexId, placement })

  return { dir, workspaceId, claude: { sessionId: claudeId, agentId: claude.agentId }, codex: { sessionId: codexId, agentId: codex.agentId } }
}

export interface AgentSeed {
  dir: string
  workspaceId: string
  sessionId: string
  agentId: string
}

export async function seedArchivedAgent({ paseo, tag }: SeedInput): Promise<AgentSeed> {
  const seeded = await seedImportedAgent({ paseo, dir: makeDir(paseo.layout, `${tag}-repo`), title: `${tag} archived agent` })
  await paseo.client.archiveAgent(seeded.agentId)

  return seeded
}

export async function seedAgentOfArchivedWorkspace({ paseo, tag }: SeedInput): Promise<AgentSeed> {
  const seeded = await seedImportedAgent({ paseo, dir: makeDir(paseo.layout, `${tag}-repo`), title: `${tag} archived workspace` })
  await paseo.client.archiveWorkspace(seeded.workspaceId)

  return seeded
}

export async function seedAgentOfRemovedProject({ paseo, tag }: SeedInput): Promise<AgentSeed> {
  const dir = makeDir(paseo.layout, `${tag}-repo`)
  const sessionId = newSessionId()
  writeClaudeSession(paseo.layout, { sessionId, cwd: dir, title: `${tag} removed project` })
  const { workspaceId, projectId } = await openDirectory(paseo, dir)
  const { agentId } = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
  await paseo.client.removeProject(projectId)

  return { dir, workspaceId, sessionId, agentId }
}

export interface HiddenWorkspaceSeed {
  dir: string
  hiddenWorkspaceId: string
  heldAgentId: string
  freeSessionId: string
}

export async function seedHiddenWorkspaceAgent({ paseo, tag }: SeedInput): Promise<HiddenWorkspaceSeed> {
  const dir = makeDir(paseo.layout, `${tag}-repo`)
  const { projectId } = await openDirectory(paseo, dir)
  const hiddenWorkspaceId = await createDirectoryWorkspace({ paseo, path: dir, projectId, background: true })
  const heldId = newSessionId()
  const freeSessionId = newSessionId()
  writeClaudeSession(paseo.layout, { sessionId: heldId, cwd: dir, title: `${tag} hidden agent` })
  writeClaudeSession(paseo.layout, { sessionId: freeSessionId, cwd: dir, title: `${tag} free session` })
  const held = await paseo.client.importAgent({ provider: Provider.Claude, sessionId: heldId, cwd: dir, workspaceId: hiddenWorkspaceId })

  return { dir, hiddenWorkspaceId, heldAgentId: held.id, freeSessionId }
}

export interface WorkspaceMatchesSeed {
  workspaceIds: { zero: string; single: string; pair: string }
}

export async function seedWorkspaceMatches({ paseo, tag }: SeedInput): Promise<WorkspaceMatchesSeed> {
  const zero = makeDir(paseo.layout, `${tag}-zero`)
  const single = makeDir(paseo.layout, `${tag}-single`)
  const pair = makeDir(paseo.layout, `${tag}-pair`)
  const workspaces = { zero: await openDirectory(paseo, zero), single: await openDirectory(paseo, single), pair: await openDirectory(paseo, pair) }
  const sessions = [
    { dir: single, title: `${tag} single agent`, workspaceId: workspaces.single.workspaceId },
    { dir: pair, title: `${tag} pair agent a`, workspaceId: workspaces.pair.workspaceId },
    { dir: pair, title: `${tag} pair agent b`, workspaceId: workspaces.pair.workspaceId },
  ]
  for (const { dir, title, workspaceId } of sessions) {
    const sessionId = newSessionId()
    writeClaudeSession(paseo.layout, { sessionId, cwd: dir, title })
    await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
  }

  return { workspaceIds: { zero: workspaces.zero.workspaceId, single: workspaces.single.workspaceId, pair: workspaces.pair.workspaceId } }
}

export interface TitledSessionsSeed {
  dir: string
  ids: { custom: string; ai: string; none: string }
}

export function seedTitledSessions({ paseo, tag }: SeedInput): TitledSessionsSeed {
  const dir = makeDir(paseo.layout, `${tag}-titles`)
  const ids = { custom: newSessionId(), ai: newSessionId(), none: newSessionId() }
  writeClaudeSession(paseo.layout, { sessionId: ids.custom, cwd: dir, titles: [`${tag} custom old`, `${tag} custom new`], aiTitles: [`${tag} ai ignored`] })
  writeClaudeSession(paseo.layout, { sessionId: ids.ai, cwd: dir, aiTitles: [`${tag} ai only`] })
  writeClaudeSession(paseo.layout, { sessionId: ids.none, cwd: dir })

  return { dir, ids }
}

export interface SessionInProjectSeed {
  root: string
  dir: string
  projectId: string
  sessionId: string
}

export async function seedCodexSessionBelowProject({ paseo, tag }: SeedInput): Promise<SessionInProjectSeed> {
  const root = makeDir(paseo.layout, `${tag}-repo`)
  const dir = makeDir(paseo.layout, `${tag}-repo`, 'service')
  const sessionId = newSessionId()
  writeCodexSession(paseo.layout, { sessionId, cwd: dir, title: `${tag} codex` })
  const { projectId } = await openDirectory(paseo, root)

  return { root, dir, projectId, sessionId }
}

export interface SessionWithoutCwdSeed {
  sessionId: string
  workspaceId: string
}

export async function seedSessionWithoutCwd({ paseo, tag }: SeedInput): Promise<SessionWithoutCwdSeed> {
  const sessionId = newSessionId()
  writeClaudeSession(paseo.layout, { sessionId, cwd: null, title: `${tag} no cwd` })
  const { workspaceId } = await openDirectory(paseo, makeDir(paseo.layout, `${tag}-repo`))

  return { sessionId, workspaceId }
}

export interface IdAndNameSeedInput extends SeedInput {
  prefix: string
}

export interface IdAndNameSeed {
  prefixedId: string
  namedId: string
}

export function seedIdAndNameMatch({ paseo, tag, prefix }: IdAndNameSeedInput): IdAndNameSeed {
  const dir = makeDir(paseo.layout, `${tag}-repo`)
  const prefixedId = `${prefix.padEnd(8, '0')}-0000-4000-8000-${newSessionId().slice(-12)}`
  const namedId = newSessionId()
  writeClaudeSession(paseo.layout, { sessionId: prefixedId, cwd: dir, title: `${tag} by id` })
  writeCodexSession(paseo.layout, { sessionId: namedId, cwd: dir, title: `notes about ${prefix}` })

  return { prefixedId, namedId }
}

export interface TwoDirectoriesSeed {
  first: string
  second: string
  sessionId: string
  workspaceId: string
}

export async function seedSessionInTwoDirectories({ paseo, tag }: SeedInput): Promise<TwoDirectoriesSeed> {
  const first = makeDir(paseo.layout, `${tag}-first`)
  const second = makeDir(paseo.layout, `${tag}-second`)
  const sessionId = newSessionId()
  writeClaudeSession(paseo.layout, { sessionId, cwd: first, title: `${tag} two dirs` })
  await Bun.sleep(20)
  writeClaudeSession(paseo.layout, { sessionId, cwd: second, title: `${tag} two dirs` })
  const { workspaceId } = await openDirectory(paseo, first)

  return { first, second, sessionId, workspaceId }
}

export interface DeletedWorktreeSeed {
  repo: string
  worktree: string
  workspaceId: string
  agentId: string
  sessionId: string
  tip: string
  transcript: string
}

interface DeletedWorktreeSeedInput extends SeedInput {
  deleteBranch?: boolean
}

export async function seedLiveAgentInDeletedWorktree({ paseo, tag, deleteBranch = false }: DeletedWorktreeSeedInput): Promise<DeletedWorktreeSeed> {
  const repo = makeRepo(paseo.layout, `${tag}-repo`)
  const worktree = addWorktree({ repo, path: join(paseo.layout.work, `${tag}-trees`, 'feature'), branch: `${tag}-feature` })
  const { projectId } = await openDirectory(paseo, repo)
  const workspaceId = await createDirectoryWorkspace({ paseo, path: worktree, projectId })
  const sessionId = newSessionId()
  const transcript = writeClaudeSession(paseo.layout, { sessionId, cwd: worktree, title: `${tag} deleted worktree` })
  const { agentId } = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
  commitFile({ checkout: worktree, file: 'feature.txt' })
  const tip = git(worktree, ['rev-parse', 'HEAD'])
  rmSync(worktree, { recursive: true, force: true })
  if (deleteBranch) {
    git(repo, ['worktree', 'prune', '--expire', 'now'])
    git(repo, ['branch', '-D', `${tag}-feature`])
  }

  return { repo, worktree, workspaceId, agentId, sessionId, tip, transcript }
}

export interface SessionInGoneDirectorySeed {
  root: string
  gone: string
  projectId: string
  sessionId: string
}

export async function seedSessionInGoneDirectory({ paseo, tag }: SeedInput): Promise<SessionInGoneDirectorySeed> {
  const root = makeDir(paseo.layout, `${tag}-root`)
  const gone = join(root, 'deleted-dir')
  const sessionId = newSessionId()
  writeClaudeSession(paseo.layout, { sessionId, cwd: gone, title: `${tag} gone dir` })
  const { projectId } = await openDirectory(paseo, root)

  return { root, gone, projectId, sessionId }
}

export interface SessionInGoneWorktreeSeed {
  repo: string
  worktree: string
  cwd: string
  projectId: string
  sessionId: string
}

export async function seedCodexSessionInDeletedWorktree({ paseo, tag }: SeedInput): Promise<SessionInGoneWorktreeSeed> {
  const repo = makeRepo(paseo.layout, `${tag}-repo`)
  const worktree = addWorktree({ repo, path: join(paseo.layout.work, `${tag}-trees`, 'feature'), branch: `${tag}-feature` })
  const sessionId = newSessionId()
  writeCodexSession(paseo.layout, { sessionId, cwd: worktree, title: `${tag} gone worktree` })
  const { projectId } = await openDirectory(paseo, repo)
  rmSync(worktree, { recursive: true, force: true })

  return { repo, worktree, cwd: worktree, projectId, sessionId }
}

export async function seedSessionBelowDeletedWorktree({ paseo, tag }: SeedInput): Promise<SessionInGoneWorktreeSeed> {
  const repo = makeRepo(paseo.layout, `${tag}-repo`)
  const worktree = addWorktree({ repo, path: join(paseo.layout.work, `${tag}-trees`, 'feature'), branch: `${tag}-feature` })
  commitFile({ checkout: worktree, file: 'packages/api/index.md' })
  const cwd = join(worktree, 'packages', 'api')
  const sessionId = newSessionId()
  writeClaudeSession(paseo.layout, { sessionId, cwd, title: `${tag} nested in gone worktree` })
  const { projectId } = await openDirectory(paseo, repo)
  rmSync(worktree, { recursive: true, force: true })

  return { repo, worktree, cwd, projectId, sessionId }
}

export interface ArchivedPaseoWorktreeSeedInput extends SeedInput {
  deleteBranch: boolean
}

export interface ArchivedPaseoWorktreeSeed {
  repo: string
  worktree: string
  workspaceId: string
  agentId: string
  removedByPaseo: boolean
  registered: boolean
  tip: string
}

export async function seedArchivedPaseoWorktree({ paseo, tag, deleteBranch }: ArchivedPaseoWorktreeSeedInput): Promise<ArchivedPaseoWorktreeSeed> {
  const repo = makeRepo(paseo.layout, `${tag}-repo`)
  const { projectId } = await openDirectory(paseo, repo)
  const { workspaceId, directory: worktree } = await createPaseoWorktree({ paseo, projectId, branch: `${tag}-feature` })
  const sessionId = newSessionId()
  writeClaudeSession(paseo.layout, { sessionId, cwd: worktree, title: `${tag} paseo worktree` })
  const { agentId } = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
  commitFile({ checkout: worktree, file: 'feature.txt' })
  const tip = git(worktree, ['rev-parse', 'HEAD'])
  await paseo.client.archiveWorkspace(workspaceId)
  const removedByPaseo = !directoryFactsOf(worktree).exists
  const registered = git(repo, ['worktree', 'list', '--porcelain']).includes(worktree)
  if (deleteBranch) git(repo, ['branch', '-D', `${tag}-feature`])

  return { repo, worktree, workspaceId, agentId, removedByPaseo, registered, tip }
}

export enum OriginBranch {
  Deleted = 'deleted',
  DeletedButTrackedWithUpstream = 'deleted-but-tracked-with-upstream',
  Unreachable = 'unreachable',
}

export interface PushedPaseoWorktreeSeedInput extends SeedInput {
  origin: OriginBranch
}

export interface PushedPaseoWorktreeSeed {
  repo: string
  worktree: string
  workspaceId: string
  agentId: string
}

export async function seedArchivedPaseoWorktreeOfPushedBranch({ paseo, tag, origin }: PushedPaseoWorktreeSeedInput): Promise<PushedPaseoWorktreeSeed> {
  const repo = makeRepo(paseo.layout, `${tag}-repo`)
  const branch = `${tag}-feature`
  const { projectId } = await openDirectory(paseo, repo)
  const { workspaceId, directory: worktree } = await createPaseoWorktree({ paseo, projectId, branch })
  commitFile({ checkout: worktree, file: 'pushed.md' })
  const bare = join(paseo.layout.work, `${tag}-origin.git`)
  git(paseo.layout.work, ['init', '-q', '--bare', bare])
  git(repo, ['remote', 'add', 'origin', bare])
  git(repo, ['push', '-q', 'origin', branch])
  if (origin === OriginBranch.DeletedButTrackedWithUpstream) {
    const upstream = join(paseo.layout.work, `${tag}-upstream.git`)
    git(paseo.layout.work, ['init', '-q', '--bare', upstream])
    git(repo, ['remote', 'add', 'upstream', upstream])
    git(repo, ['push', '-q', 'upstream', branch])
    git(repo, ['fetch', '-q', 'upstream'])
  }
  const sessionId = newSessionId()
  writeClaudeSession(paseo.layout, { sessionId, cwd: worktree, title: `${tag} pushed paseo worktree` })
  const { agentId } = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
  await paseo.client.archiveWorkspace(workspaceId)
  git(repo, ['branch', '-D', '-q', branch])
  match(origin)
    .with(OriginBranch.Deleted, () => git(repo, ['push', '-q', 'origin', '--delete', branch]))
    .with(OriginBranch.DeletedButTrackedWithUpstream, () => git(bare, ['update-ref', '-d', `refs/heads/${branch}`]))
    .with(OriginBranch.Unreachable, () => {
      git(repo, ['update-ref', '-d', `refs/remotes/origin/${branch}`])
      rmSync(bare, { recursive: true, force: true })
    })
    .exhaustive()

  return { repo, worktree, workspaceId, agentId }
}

export interface NestedPaseoWorktreeSeed {
  repo: string
  root: string
  cwd: string
  workspaceId: string
  agentId: string
  projectFolder: string
  removedByPaseo: boolean
}

export async function seedArchivedPaseoWorktreeOfSubdirectoryProject({ paseo, tag }: SeedInput): Promise<NestedPaseoWorktreeSeed> {
  const repo = makeRepo(paseo.layout, `${tag}-repo`)
  commitFile({ checkout: repo, file: 'app/app.md' })
  const { projectId } = await openDirectory(paseo, join(repo, 'app'))
  const { workspaceId, directory: cwd } = await createPaseoWorktree({ paseo, projectId, branch: `${tag}-feature` })
  const root = git(cwd, ['rev-parse', '--show-toplevel'])
  const sessionId = newSessionId()
  writeClaudeSession(paseo.layout, { sessionId, cwd, title: `${tag} nested paseo worktree` })
  const { agentId } = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })
  await paseo.client.archiveWorkspace(workspaceId)

  return { repo, root, cwd, workspaceId, agentId, projectFolder: relative(root, cwd), removedByPaseo: !directoryFactsOf(root).exists }
}

export interface CommittedFileInput {
  checkout: string
  file: string
}

export function commitFile({ checkout, file }: CommittedFileInput): void {
  mkdirSync(join(checkout, file, '..'), { recursive: true })
  writeFileSync(join(checkout, file), `${file}\n`)
  git(checkout, ['add', file])
  git(checkout, ['commit', '-q', '-m', `add ${file}`])
}

export interface PaseoWorktreeInput {
  paseo: IsolatedPaseo
  projectId: string
  branch: string
}

export interface PaseoWorktree {
  workspaceId: string
  directory: string
}

export async function createPaseoWorktree({ paseo, projectId, branch }: PaseoWorktreeInput): Promise<PaseoWorktree> {
  const created = await paseo.client.createWorkspace({ source: { kind: 'worktree', projectId, action: 'branch-off', branchName: branch, refName: 'main' } })
  if (!created.workspace?.workspaceDirectory) throw new Error(`creating a Paseo worktree failed: ${created.error ?? 'no workspace'}`)

  return { workspaceId: created.workspace.id, directory: created.workspace.workspaceDirectory }
}

interface ImportedAgentSeedInput {
  paseo: IsolatedPaseo
  dir: string
  title: string
}

async function seedImportedAgent({ paseo, dir, title }: ImportedAgentSeedInput): Promise<AgentSeed> {
  const sessionId = newSessionId()
  writeClaudeSession(paseo.layout, { sessionId, cwd: dir, title })
  const { workspaceId } = await openDirectory(paseo, dir)
  const { agentId } = await importSession({ paseo, provider: Provider.Claude, sessionId, placement: { kind: PlacementChoiceKind.Workspace, workspaceId } })

  return { dir, workspaceId, sessionId, agentId }
}
