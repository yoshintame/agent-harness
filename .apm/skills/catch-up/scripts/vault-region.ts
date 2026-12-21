#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { EXIT_USAGE, fail, parseCli, usageError } from './lib/cli.ts'
import { git, nonEmptyLines, nulFields } from './lib/git.ts'
import { bullets, cell, EMPTY, table, truncate } from './lib/md.ts'
import { writeReport } from './lib/report.ts'
import { localDateTime, localIso } from './lib/time.ts'

interface VtBacklink {
  note: VtNote
  field: string
}
interface VtNote {
  path: string
  basename: string
  type: string | readonly string[] | undefined
  data: Record<string, unknown>
  text(): Promise<string>
  backlinks(): readonly VtBacklink[]
}
interface VtVault {
  findMany(selector: { where: Record<string, unknown> }): readonly VtNote[]
  close(): void
}
interface VtModule {
  openVault(opts: { root: string }): Promise<VtVault>
}

type Dir = 'anchor' | 'out' | 'back' | 'grep'
const DIR_ORDER: readonly Dir[] = ['anchor', 'out', 'back', 'grep']
interface Entry {
  note: VtNote
  hop: number | null
  dirs: Set<Dir>
}
interface Commit {
  date: string
  iso: string
  hash: string
  subject: string
}
type GitState = 'clean' | 'modified' | 'untracked' | 'no-commit' | 'no-git'
interface Row {
  path: string
  type: string
  status: string
  hop: string
  commit: Commit | null
  mtime: number
  updated: number
  state: GitState
}
interface GitInfo {
  top: string
  prefix: string
  branch: string
  head: string
}
interface Report {
  anchors: readonly string[]
  root: string
  git: GitInfo | null
  snapshot: number
  hops: number
  grep: readonly string[]
  region: ReadonlyMap<string, Entry>
  vaultSize: number
  rows: Row[]
}

const PROG = 'vault-region'
const USAGE = 'usage: vault-region.ts --vault <abs vault root> <anchor> [<anchor>…] [--hops N] [--grep <regex>]…'
const STATUS_ORDER = ['superseded', 'deprecated', 'obsolete', 'draft', 'open', 'in-progress']
const LOG_PATHS_PER_CALL = 500
const SUBJECT_MAX = 60
const CLOSE_MATCHES_MAX = 10
const NOTES_HEADING = '## Notes'
const STATUS_HEADING = '## Status flags'
const DIRTY_HEADING = '## Dirty'
const DIRTY_STATES: ReadonlySet<GitState> = new Set(['modified', 'untracked', 'no-commit'])

function scalar(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (Array.isArray(value)) return value.map(scalar).join(',')
  return String(value)
}

function closeMatches(query: string, notes: readonly VtNote[]): string[] {
  const q = query.toLowerCase()
  return notes
    .filter((n) => {
      const base = n.basename.toLowerCase()
      return base.includes(q) || q.includes(base)
    })
    .map((n) => n.path)
    .sort()
    .slice(0, CLOSE_MATCHES_MAX)
}

function resolveAnchor(raw: string, root: string, notes: readonly VtNote[]): VtNote | string {
  const query = (isAbsolute(raw) ? relative(root, raw) : raw).replace(/^\.\//, '')
  const withExt = query.endsWith('.md') ? query : `${query}.md`
  const byPath = notes.find((n) => n.path === withExt)
  if (byPath) return byPath
  const base = withExt.slice(0, -3).split('/').pop()!
  const byBase = notes.filter((n) => n.basename === base)
  if (byBase.length === 1) return byBase[0]!
  if (byBase.length > 1) return `ambiguous anchor "${raw}", candidates:\n${byBase.map((n) => `  ${n.path}`).join('\n')}`
  const close = closeMatches(base, notes)
  return `unknown anchor "${raw}"${close.length > 0 ? `, close matches:\n${close.map((p) => `  ${p}`).join('\n')}` : ''}`
}

function linkGraph(notes: readonly VtNote[]) {
  const out = new Map<string, Set<string>>()
  const back = new Map<string, Set<string>>()
  const add = (map: Map<string, Set<string>>, from: string, to: string) => {
    const set = map.get(from) ?? new Set<string>()
    set.add(to)
    map.set(from, set)
  }
  for (const note of notes) {
    for (const link of note.backlinks()) {
      if (link.field === 'body' || link.note.path === note.path) continue
      add(out, link.note.path, note.path)
      add(back, note.path, link.note.path)
    }
  }
  return { out, back }
}

function walkRegion(anchors: readonly VtNote[], notes: readonly VtNote[], hops: number): Map<string, Entry> {
  const byPath = new Map(notes.map((n) => [n.path, n]))
  const { out, back } = linkGraph(notes)
  const region = new Map<string, Entry>()
  let frontier: string[] = []
  for (const anchor of anchors) {
    if (region.has(anchor.path)) continue
    region.set(anchor.path, { note: anchor, hop: 0, dirs: new Set(['anchor']) })
    frontier.push(anchor.path)
  }
  for (let hop = 1; hop <= hops && frontier.length > 0; hop++) {
    const next: string[] = []
    for (const from of frontier) {
      for (const [dir, edges] of [['out', out], ['back', back]] as const) {
        for (const to of edges.get(from) ?? []) {
          const existing = region.get(to)
          if (existing === undefined) {
            region.set(to, { note: byPath.get(to)!, hop, dirs: new Set([dir]) })
            next.push(to)
          } else if (existing.hop === hop) {
            existing.dirs.add(dir)
          }
        }
      }
    }
    frontier = next
  }
  return region
}

async function addGrepHits(region: Map<string, Entry>, notes: readonly VtNote[], patterns: readonly RegExp[]) {
  const matches = await Promise.all(
    notes.map(async (note) => {
      if (patterns.some((p) => p.test(note.path))) return true
      const body = await note.text()
      return patterns.some((p) => p.test(body))
    }),
  )
  notes.forEach((note, i) => {
    if (!matches[i]) return
    const existing = region.get(note.path)
    if (existing) existing.dirs.add('grep')
    else region.set(note.path, { note, hop: null, dirs: new Set(['grep']) })
  })
}

async function gitInfo(root: string): Promise<GitInfo | null> {
  const top = await git(root, 'rev-parse', '--show-toplevel')
  if (top === '') return null
  const [prefix, branch, head] = await Promise.all([
    git(root, 'rev-parse', '--show-prefix'),
    git(top, 'rev-parse', '--abbrev-ref', 'HEAD'),
    git(top, 'log', '-1', '--format=%h %cI %s'),
  ])
  return { top, prefix, branch: branch || '?', head: head || '(no commits)' }
}

async function lastCommits(info: GitInfo, paths: readonly string[]): Promise<Map<string, Commit>> {
  const chunks: string[][] = []
  for (let i = 0; i < paths.length; i += LOG_PATHS_PER_CALL) {
    chunks.push(paths.slice(i, i + LOG_PATHS_PER_CALL).map((p) => info.prefix + p))
  }
  const outputs = await Promise.all(
    chunks.map((chunk) =>
      git(info.top, 'log', '--format=%x01%cs%x09%h%x09%cI%x09%s', '--name-only', '--no-renames', '--', ...chunk),
    ),
  )
  const found = new Map<string, Commit>()
  outputs.forEach((out, i) => {
    const wanted = new Set(chunks[i])
    let current: Commit | null = null
    for (const line of nonEmptyLines(out)) {
      if (line.startsWith('\x01')) {
        const [date, hash, iso, ...subject] = line.slice(1).split('\t')
        current = { date: date!, hash: hash!, iso: iso!, subject: subject.join('\t') }
        continue
      }
      if (current === null || !wanted.has(line)) continue
      const rel = line.slice(info.prefix.length)
      if (!found.has(rel)) found.set(rel, current)
    }
  })
  return found
}

async function dirtyStates(info: GitInfo): Promise<Map<string, GitState>> {
  const out = await git(
    info.top,
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--',
    info.prefix === '' ? '.' : info.prefix,
  )
  const states = new Map<string, GitState>()
  const parts = nulFields(out)
  for (let i = 0; i < parts.length; i++) {
    const item = parts[i]!
    if (item.length < 4) continue
    const xy = item.slice(0, 2)
    const path = item.slice(3)
    if (xy[0] === 'R' || xy[0] === 'C') i++
    if (!path.startsWith(info.prefix)) continue
    states.set(path.slice(info.prefix.length), xy === '??' ? 'untracked' : 'modified')
  }
  return states
}

async function buildRows(root: string, region: ReadonlyMap<string, Entry>, info: GitInfo | null): Promise<Row[]> {
  const paths = [...region.keys()].sort()
  const [commits, dirty] =
    info === null
      ? [new Map<string, Commit>(), new Map<string, GitState>()]
      : await Promise.all([lastCommits(info, paths), dirtyStates(info)])
  const rows = paths.map((path): Row => {
    const entry = region.get(path)!
    const mtime = statSync(join(root, path)).mtimeMs
    const commit = commits.get(path) ?? null
    const commitMs = commit ? Date.parse(commit.iso) : 0
    const state: GitState = info === null ? 'no-git' : (dirty.get(path) ?? (commit === null ? 'no-commit' : 'clean'))
    return {
      path,
      type: scalar(entry.note.type),
      status: scalar(entry.note.data['status']),
      hop: `${entry.hop ?? '-'} ${DIR_ORDER.filter((d) => entry.dirs.has(d)).join('+')}`,
      commit,
      mtime,
      updated: Math.max(commitMs, mtime),
      state,
    }
  })
  return rows.sort((a, b) => b.updated - a.updated || a.path.localeCompare(b.path))
}

function statusRank(status: string): number {
  const i = STATUS_ORDER.indexOf(status.toLowerCase())
  return i === -1 ? STATUS_ORDER.length : i
}

function renderHeader(r: Report): string[] {
  const count = (pred: (e: Entry) => boolean) => [...r.region.values()].filter(pred).length
  const hopCounts = Array.from({ length: r.hops }, (_, i) => `, hop${i + 1} ${count((e) => e.hop === i + 1)}`).join('')
  const grepOnly = r.grep.length > 0 ? `, grep-only ${count((e) => e.hop === null)}` : ''
  const lines = [`# Vault region: ${r.anchors.join(', ')}`, '', `- vault: ${r.root}`]
  if (r.git === null) lines.push('- git: not a git repository')
  else {
    lines.push(`- git: ${realpathSync(r.git.top)} (vault prefix: ${r.git.prefix === '' ? '.' : r.git.prefix})`)
    lines.push(`- HEAD: ${r.git.branch} ${r.git.head}`)
  }
  lines.push(`- snapshot: ${localIso(r.snapshot)}`)
  lines.push(`- notes: ${r.region.size} (anchors ${count((e) => e.hop === 0)}${hopCounts}${grepOnly}) of ${r.vaultSize} in vault`)
  lines.push(
    `- params: hops ${r.hops}, frontmatter links only${r.grep.length > 0 ? `, grep ${r.grep.map((g) => `/${g}/i`).join(' ')}` : ''}`,
  )
  return lines
}

function renderNotes(rows: readonly Row[]): string[] {
  return [
    NOTES_HEADING,
    '',
    ...table(
      ['updated', 'path', 'type', 'status', 'hop/dir', 'last commit', 'subject', 'git'],
      rows.map((r) => [
        localDateTime(r.updated),
        cell(r.path),
        cell(r.type),
        cell(r.status),
        r.hop,
        r.commit ? `${r.commit.date} ${r.commit.hash}` : '-',
        r.commit ? cell(truncate(r.commit.subject, SUBJECT_MAX)) : '-',
        r.state === 'clean' ? '' : r.state,
      ]),
    ),
  ]
}

function renderStatusFlags(rows: readonly Row[]): string[] {
  const groups = Map.groupBy(
    rows.filter((r) => r.status !== ''),
    (r) => r.status,
  )
  const statuses = [...groups.keys()].sort((a, b) => statusRank(a) - statusRank(b) || a.localeCompare(b))
  if (statuses.length === 0) return [STATUS_HEADING, '', EMPTY]
  return [
    STATUS_HEADING,
    '',
    ...statuses.flatMap((status, i) => {
      const group = groups.get(status)!
      return [
        ...(i > 0 ? [''] : []),
        `### ${status} (${group.length})`,
        '',
        ...group.map((r) => `- ${r.path} (${r.type || '-'}, ${localDateTime(r.updated)})`),
      ]
    }),
  ]
}

function renderDirty(r: Report): string[] {
  if (r.git === null) return [DIRTY_HEADING, '', '(not a git repository)']
  const dirty = r.rows.filter((row) => DIRTY_STATES.has(row.state))
  return [DIRTY_HEADING, '', ...bullets(dirty.map((row) => `${row.state}: ${row.path} (mtime ${localDateTime(row.mtime)})`))]
}

function render(r: Report): string {
  const sections = [renderHeader(r), renderNotes(r.rows), renderStatusFlags(r.rows), renderDirty(r)]
  return `${sections.map((s) => s.join('\n')).join('\n\n')}\n`
}

const { values, positionals } = parseCli(PROG, USAGE, {
  vault: { type: 'string' },
  hops: { type: 'string', default: '1' },
  grep: { type: 'string', multiple: true, default: [] },
})

if (!values.vault) usageError(PROG, '--vault is required', USAGE)
if (positionals.length === 0) usageError(PROG, 'at least one anchor is required', USAGE)
const hops = Number(values.hops)
if (!Number.isInteger(hops) || hops < 0) usageError(PROG, `--hops must be a non-negative integer, got "${values.hops}"`, USAGE)
const patterns = values.grep.map((p) => {
  try {
    return new RegExp(p, 'i')
  } catch (error) {
    return usageError(PROG, `invalid --grep regex: ${(error as Error).message}`, USAGE)
  }
})

const root = resolve(values.vault)
if (!existsSync(root) || !statSync(root).isDirectory()) fail(PROG, `vault root not found: ${root}`, EXIT_USAGE)

let modulePath: string
try {
  modulePath = Bun.resolveSync('vault-types', root)
} catch {
  fail(PROG, `vault-types is not installed for ${root} (expected node_modules/vault-types)`, EXIT_USAGE)
}
const vt = (await import(modulePath)) as VtModule
const vault = await vt.openVault({ root })
const notes = vault.findMany({ where: {} })

const anchors = positionals.map((raw) => {
  const resolved = resolveAnchor(raw, root, notes)
  if (typeof resolved !== 'string') return resolved
  vault.close()
  return fail(PROG, resolved)
})

const region = walkRegion(anchors, notes, hops)
if (patterns.length > 0) await addGrepHits(region, notes, patterns)
const info = await gitInfo(root)
const rows = await buildRows(root, region, info)
vault.close()

writeReport(
  'vault',
  render({
    anchors: positionals,
    root,
    git: info,
    snapshot: Date.now(),
    hops,
    grep: values.grep,
    region,
    vaultSize: notes.length,
    rows,
  }),
)
