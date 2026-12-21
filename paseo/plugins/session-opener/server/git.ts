import { execFile } from 'node:child_process'
import { dirname } from 'node:path'

import { type GitPort, type GitWorktree, type RemoteBranchRequest, RemoteBranchState } from './directory-recovery'

const GIT_TIMEOUT_MS = 30_000
const REMOTE_TIMEOUT_MS = 10_000
const LS_REMOTE_NO_MATCH_EXIT_CODE = 2
const PULL_REQUEST_REMOTE_PREFIX = 'paseo-pr-'
const SSH_BATCH_MODE = '-oBatchMode=yes'

export const nodeGit: GitPort = {
  worktreesOf: async (repo) => {
    const output = await runGit(['-C', repo, 'worktree', 'list', '--porcelain']).catch(() => null)
    return output === null ? null : parseWorktrees(output)
  },
  branchExists: async ({ repo, branch }) =>
    runGit(['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(
      () => true,
      () => false,
    ),
  remotesWithBranch: async ({ repo, branch }) => {
    const candidates = (await remotesOf(repo)).filter((remote) => !remote.startsWith(PULL_REQUEST_REMOTE_PREFIX))
    const having = await Promise.all(
      candidates.map((remote) =>
        runGit(['-C', repo, 'show-ref', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`]).then(
          () => remote,
          () => null,
        ),
      ),
    )
    return having.filter((remote) => remote !== null)
  },
  remotesOf: (repo) => remotesOf(repo),
  mainRepoOf: async (directory) => {
    const commonDir = await runGit(['-C', directory, 'rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => null)
    if (commonDir === null) return null
    const trimmed = commonDir.trim()
    return trimmed.endsWith('/.git') ? dirname(trimmed) : trimmed
  },
  addWorktree: async ({ repo, path, branch }) => {
    await runGit(['-C', repo, 'worktree', 'add', '--force', path, branch])
  },
  remoteBranchStateOf: (request) => remoteBranchStateOf({ ...request, timeoutMs: REMOTE_TIMEOUT_MS }),
}

export interface RemoteBranchStateInput extends RemoteBranchRequest {
  timeoutMs: number
}

export async function remoteBranchStateOf({ repo, remote, branch, timeoutMs }: RemoteBranchStateInput): Promise<RemoteBranchState> {
  const ref = `refs/heads/${branch}`
  const sshCommand = await batchSshCommandOf(repo)
  const listed = await runGit(['-C', repo, 'ls-remote', '--exit-code', '--heads', remote, ref], { timeoutMs, env: { GIT_SSH_COMMAND: sshCommand } }).catch((error: unknown) => (exitCodeOf(error) === LS_REMOTE_NO_MATCH_EXIT_CODE ? '' : null))
  if (listed === null) return RemoteBranchState.Unreachable

  return listed.split('\n').some((line) => line.split('\t')[1] === ref) ? RemoteBranchState.Present : RemoteBranchState.Absent
}

export function parseWorktrees(porcelain: string): GitWorktree[] {
  return porcelain
    .split(/\n\n+/)
    .map((block) => block.split('\n'))
    .flatMap((lines): GitWorktree[] => {
      const path = valueOf(lines, 'worktree ')
      if (path === null) return []
      const ref = valueOf(lines, 'branch ')
      return [{ path, branch: ref?.replace(/^refs\/heads\//, '') ?? null, prunable: lines.some((line) => line.startsWith('prunable')) }]
    })
}

async function remotesOf(repo: string): Promise<string[]> {
  const remotes = await runGit(['-C', repo, 'remote']).catch(() => '')

  return remotes
    .split('\n')
    .map((remote) => remote.trim())
    .filter((remote) => remote !== '')
}

function valueOf(lines: string[], prefix: string): string | null {
  return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length) ?? null
}

async function batchSshCommandOf(repo: string): Promise<string> {
  return `${await selectedSshCommandOf(repo)} ${SSH_BATCH_MODE}`
}

async function selectedSshCommandOf(repo: string): Promise<string> {
  const fromEnv = process.env.GIT_SSH_COMMAND
  if (fromEnv) return fromEnv
  const fromConfig = await runGit(['-C', repo, 'config', '--get', 'core.sshCommand']).then(
    (value) => value.trim() || null,
    () => null,
  )
  if (fromConfig !== null) return fromConfig
  const program = process.env.GIT_SSH

  return program ? shellQuoted(program) : 'ssh'
}

function shellQuoted(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

interface RunGitOptions {
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

function runGit(args: string[], { timeoutMs = GIT_TIMEOUT_MS, env = {} }: RunGitOptions = {}): Promise<string> {
  const command = `git ${args.slice(2).join(' ')}`

  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } }, (error, stdout, stderr) => {
      clearTimeout(timer)
      if (error) reject(new Error(`${command} failed: ${stderr.trim() || error.message}`, { cause: error }))
      else resolve(stdout)
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${command} timed out after ${timeoutMs} ms`))
    }, timeoutMs)
  })
}

function exitCodeOf(error: unknown): number | null {
  const cause = error instanceof Error ? error.cause : null

  return cause instanceof Error && 'code' in cause && typeof cause.code === 'number' ? cause.code : null
}
