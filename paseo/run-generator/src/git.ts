import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const GIT_ENV = { GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }

interface GitInput {
  cwd: string
  args: string[]
}

interface GitResult {
  status: number
  stdout: string
  stderr: string
}

function git({ cwd, args }: GitInput): GitResult {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...GIT_ENV } })
  if (result.error) throw new Error(`git ${args.join(' ')} failed: ${result.error.message}`)
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }
}

export function topLevelOf(path: string): string | null {
  const result = git({ cwd: path, args: ['rev-parse', '--show-toplevel'] })
  return result.status === 0 ? resolve(result.stdout.trim()) : null
}

export function mainCheckoutOf(root: string): string {
  const result = git({ cwd: root, args: ['worktree', 'list', '--porcelain'] })
  const first = result.status === 0 ? result.stdout.split('\n').find((line) => line.startsWith('worktree ')) : undefined
  return first === undefined ? root : resolve(first.slice('worktree '.length))
}

interface RepoFileInput {
  root: string
  file: string
}

export function isTracked({ root, file }: RepoFileInput): boolean {
  return git({ cwd: root, args: ['ls-files', '--error-unmatch', '--', file] }).status === 0
}

export function isIgnored({ root, file }: RepoFileInput): boolean {
  return git({ cwd: root, args: ['check-ignore', '-q', '--', file] }).status === 0
}

export function excludeFileOf(root: string): string {
  const result = git({ cwd: root, args: ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'] })
  if (result.status !== 0) throw new Error(`cannot resolve info/exclude for ${root}: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

export function addLocalExclude({ root, file }: RepoFileInput): string {
  const excludeFile = excludeFileOf(root)
  const pattern = `/${file}`
  const current = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : ''
  if (current.split('\n').some((line) => line.trim() === pattern)) return excludeFile
  mkdirSync(dirname(excludeFile), { recursive: true })
  const separator = current.length === 0 ? '' : current.endsWith('\n') ? '' : '\n'
  appendFileSync(excludeFile, `${separator}${pattern}\n`)
  return excludeFile
}
