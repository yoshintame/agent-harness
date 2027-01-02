import { join } from 'node:path'
import { type ExportResult, printExport } from './extract'
import { exportedVersion, exportSubdir, GitError, gitOk, nonEmptyLines, vendorDir } from './shared'

export interface Report {
  dir: string
  changed: string[]
}

export type Exporter = (dir: string) => ExportResult

export function preflight(repo = vendorDir): void {
  if (nonEmptyLines(gitOk(repo, ['status', '--porcelain', '--untracked-files=no'])).length > 0) {
    throw new GitError(`${repo} has uncommitted changes; commit or discard them first`)
  }
}

export function plainSink(dir: string, exporter: Exporter): Report {
  printExport(exporter(dir))
  return { dir, changed: [] }
}

export function gitSink(exporter: Exporter, repo = vendorDir): Report {
  preflight(repo)
  const dir = join(repo, exportSubdir)
  const previous = exportedVersion(dir) ?? 'unknown'
  const result = exporter(dir)
  printExport(result)

  gitOk(repo, ['add', '-A', '--', exportSubdir])
  const changed = nonEmptyLines(gitOk(repo, ['diff', '--cached', '--name-status', '--', exportSubdir]))
  if (changed.length === 0) {
    console.log(`${repo}: no changes against ${previous}`)
    return { dir, changed }
  }
  const version = result.version ?? 'unknown'
  gitOk(repo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-verify', '-m', `upstream: Claude Code ${version}`])
  console.log(`committed to ${repo} (${previous} -> ${version}):`)
  for (const line of changed) console.log(`  ${line}`)
  return { dir, changed }
}
