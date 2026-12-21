#!/usr/bin/env bun
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

export const AUDIT_THRESHOLD = { documents: 3, lines: 100 }

const DOC_EXTENSION = /\.mdx?$/i
export const SNAPSHOT_ROOT = process.platform === 'darwin' ? '/tmp' : tmpdir()

type Options = {
  repo: string
  sha: string | null
  before: string | null
  subject: string | null
  snapshot: boolean
  paths: string[]
}

type Target = { path: string; from?: string; status: string; added: number; deleted: number }

class ScopeError extends Error {}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2)
    if (argv[0] === '--cleanup') console.log(cleanupSnapshot(argv[1] ?? usage('--cleanup needs a path'), argv[2] === '--sha' && argv[3] ? argv[3] : usage('--cleanup needs --sha')))
    else console.log(JSON.stringify(computeScope(parseArgs(argv)), null, 2))
  } catch (error) {
    if (!(error instanceof ScopeError)) throw error
    console.error(`audit-scope: ${error.message}`)
    process.exit(1)
  }
}

function parseArgs(argv: string[]): Options {
  const options: Options = { repo: process.cwd(), sha: null, before: null, subject: null, snapshot: false, paths: [] }
  const separator = argv.indexOf('--')
  const flags = separator === -1 ? argv : argv.slice(0, separator)
  options.paths = separator === -1 ? [] : argv.slice(separator + 1)
  for (let index = 0; index < flags.length; index++) {
    const flag = flags[index]
    if (flag === '--snapshot') {
      options.snapshot = true
      continue
    }
    const value = flags[++index]
    if (value === undefined) usage(`${flag} needs a value`)
    if (flag === '--repo') options.repo = value
    else if (flag === '--sha') options.sha = value
    else if (flag === '--before') options.before = value
    else if (flag === '--subject') options.subject = value
    else usage(`unknown flag ${flag}`)
  }
  if (options.paths.length === 0) usage('pass the committed paths after --')
  if (options.sha === null && (options.before === null || options.subject === null)) usage('pass --sha, or --before with --subject')
  return options
}

function usage(message: string): never {
  console.error(`audit-scope: ${message}`)
  console.error('usage: audit-scope.ts --repo <repo> (--sha <sha> | --before <sha> --subject <subject>) [--snapshot] -- <path>...')
  console.error('       audit-scope.ts --cleanup <snapshot> --sha <sha>')
  process.exit(2)
}

export function computeScope(options: Options) {
  const repo = git(options.repo, ['rev-parse', '--show-toplevel']).trim()
  const paths = new Set(options.paths.map((path) => normalizePath(repo, options.repo, path)))
  const author = git(repo, ['config', 'user.email']).trim()
  if (author === '') throw new ScopeError('git user.email is not set, cannot attribute the commit')
  const sha = options.sha === null ? findCommit(repo, options.before!, options.subject!, author, paths) : verifyCommit(repo, options.sha, author, paths)
  const { targets, deleted, ignored } = classifyChanges(repo, sha)
  const documents = targets.length + deleted.length
  const lines = [...targets, ...deleted].reduce((sum, entry) => sum + entry.added + entry.deleted, 0)
  const audit = targets.length > 0 && (documents >= AUDIT_THRESHOLD.documents || lines >= AUDIT_THRESHOLD.lines)
  const snapshot = audit && options.snapshot ? writeSnapshot(repo, sha, targets) : null
  return { repo, sha, audit, documents, lines, threshold: AUDIT_THRESHOLD, targets, deleted, ignored, snapshot }
}

function normalizePath(repo: string, base: string, path: string): string {
  const given = isAbsolute(path) ? path : resolve(base, path)
  const absolute = join(realExisting(dirname(given)), basename(given))
  const relativePath = relative(realpathSync(repo), absolute)
  if (relativePath === '..' || relativePath.startsWith('../') || isAbsolute(relativePath)) throw new ScopeError(`path is outside the repository: ${path}`)
  return relativePath.split('\\').join('/')
}

function realExisting(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  const parent = dirname(path)
  return parent === path ? path : join(realExisting(parent), basename(path))
}

function findCommit(repo: string, before: string, subject: string, author: string, paths: Set<string>): string {
  const base = resolveCommit(repo, before)
  if (!isAncestor(repo, base, 'HEAD')) throw new ScopeError(`${before} is not an ancestor of HEAD`)
  const candidates = git(repo, ['rev-list', `${base}..HEAD`]).split('\n').filter(Boolean).filter((sha) => matches(repo, sha, author, paths) && commitSubject(repo, sha) === subject)
  if (candidates.length === 0) throw new ScopeError(`no commit after ${before} by ${author} with this subject and only the given paths`)
  if (candidates.length > 1) throw new ScopeError(`ambiguous: ${candidates.length} commits after ${before} match (${candidates.join(', ')})`)
  return candidates[0]
}

function verifyCommit(repo: string, sha: string, author: string, paths: Set<string>): string {
  const full = resolveCommit(repo, sha)
  if (!matches(repo, full, author, paths)) throw new ScopeError(`${sha} is not a single-parent commit by ${author} that touches only the given paths`)
  return full
}

function matches(repo: string, sha: string, author: string, paths: Set<string>): boolean {
  const [parents, email] = git(repo, ['show', '-s', '--format=%P%x00%ae', sha]).trim().split('\0')
  if (parents.split(' ').filter(Boolean).length > 1) return false
  if (email.toLowerCase() !== author.toLowerCase()) return false
  const files = splitZ(git(repo, ['diff-tree', '-r', '-z', '--no-renames', '--name-only', '--no-commit-id', '--root', sha]))
  return files.length > 0 && files.every((file) => paths.has(file))
}

function classifyChanges(repo: string, sha: string) {
  const fields = splitZ(git(repo, ['diff-tree', '-r', '-z', '-M', '--raw', '--numstat', '--no-commit-id', '--root', sha]))
  const statuses: { status: string; path: string; from?: string }[] = []
  let index = 0
  while (index < fields.length && fields[index].startsWith(':')) {
    const status = fields[index].split(' ').at(-1)!
    if (/^[RC]/.test(status)) {
      statuses.push({ status: status[0], from: fields[index + 1], path: fields[index + 2] })
      index += 3
    } else {
      statuses.push({ status, path: fields[index + 1] })
      index += 2
    }
  }
  const targets: Target[] = []
  const deleted: Target[] = []
  const ignored: string[] = []
  for (const entry of statuses) {
    const [added, removed] = fields[index].split('\t')
    index += /^[RC]$/.test(entry.status) ? 3 : 1
    const binary = added === '-' || removed === '-'
    if (binary || !DOC_EXTENSION.test(entry.path)) {
      ignored.push(entry.path)
      continue
    }
    const record: Target = { path: entry.path, status: entry.status, added: Number(added), deleted: Number(removed) }
    if (entry.from !== undefined) record.from = entry.from
    ;(entry.status === 'D' ? deleted : targets).push(record)
  }
  return { targets, deleted, ignored }
}

export function writeSnapshot(repo: string, sha: string, targets: Pick<Target, 'path'>[]): string {
  const root = mkdtempSync(join(SNAPSHOT_ROOT, snapshotPrefix(sha)))
  try {
    for (const target of targets) {
      const file = join(root, target.path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, gitBytes(repo, ['show', `${sha}:${target.path}`]))
    }
  } catch (error) {
    rmSync(root, { force: true, recursive: true })
    throw error
  }
  return root
}

export function cleanupSnapshot(path: string, sha: string): string {
  if (!existsSync(path)) return `snapshot already gone: ${path}`
  const stat = lstatSync(path)
  const own = stat.isDirectory() && stat.uid === process.getuid?.()
  const placed = realpathSync(dirname(path)) === realpathSync(SNAPSHOT_ROOT) && basename(path).startsWith(snapshotPrefix(sha))
  if (!own || !placed) throw new ScopeError(`refusing to remove ${path}: not a doc-lint snapshot of ${sha}`)
  rmSync(path, { force: true, recursive: true })
  return `snapshot removed: ${path}`
}

function snapshotPrefix(sha: string): string {
  if (!/^[0-9a-f]{12,64}$/i.test(sha)) throw new ScopeError(`not a commit SHA: ${sha}`)
  return `doc-lint-${sha.slice(0, 12)}-`
}

function resolveCommit(repo: string, ref: string): string {
  return git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim()
}

function isAncestor(repo: string, ancestor: string, descendant: string): boolean {
  return Bun.spawnSync(['git', '-C', repo, 'merge-base', '--is-ancestor', ancestor, descendant]).exitCode === 0
}

function commitSubject(repo: string, sha: string): string {
  return git(repo, ['show', '-s', '--format=%s', sha]).replace(/\n$/, '')
}

function splitZ(output: string): string[] {
  return output.split('\0').filter((field) => field !== '').map((field) => field.replace(/^\n/, ''))
}

function git(repo: string, args: string[]): string {
  return gitBytes(repo, args).toString('utf8')
}

function gitBytes(repo: string, args: string[]): Buffer {
  const result = Bun.spawnSync(['git', '-C', repo, ...args], { stderr: 'pipe' })
  if (result.exitCode !== 0) throw new ScopeError(`git ${args.join(' ')} failed: ${result.stderr.toString().trim()}`)
  return Buffer.from(result.stdout)
}
