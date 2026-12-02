#!/usr/bin/env bun
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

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

const statusOrder = [
  'superseded',
  'deprecated',
  'obsolete',
  'draft',
  'open',
  'in-progress',
]
const usage =
  'usage: vault-region.ts --vault <abs vault root> <anchor> [<anchor>…] [--hops N] [--grep <regex>]…'

function fail(message: string, code = 2): never {
  process.stderr.write(`${message}\n`)
  process.exit(code)
}

function git(cwd: string, args: string[]): string | null {
  const result = spawnSync('git', ['-C', cwd, '-c', 'core.quotePath=false', ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' },
  })
  return result.status === 0 ? result.stdout : null
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function localDateTime(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function localIso(ms: number): string {
  const d = new Date(ms)
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return `${localDateTime(ms).replace(' ', 'T')}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

function cell(value: string): string {
  return value.replaceAll('|', '\\|').replaceAll('\n', ' ')
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

function scalar(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (Array.isArray(value)) return value.map(scalar).join(',')
  return String(value)
}

function levenshtein(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!
    prev[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1))
      diag = tmp
    }
  }
  return prev[b.length]!
}

function closeMatches(query: string, notes: readonly VtNote[]): string[] {
  const q = query.toLowerCase()
  return notes
    .map((n) => {
      const base = n.basename.toLowerCase()
      const score = base.includes(q) || q.includes(base) ? 0 : levenshtein(q, base)
      return { path: n.path, score }
    })
    .filter((m) => m.score <= Math.max(3, Math.floor(q.length / 3)))
    .sort((a, b) => a.score - b.score || a.path.localeCompare(b.path))
    .slice(0, 10)
    .map((m) => m.path)
}

function resolveAnchor(raw: string, root: string, notes: readonly VtNote[]): VtNote[] | string {
  let query = raw
  if (isAbsolute(query)) query = relative(root, query)
  query = query.replace(/^\.\//, '')
  const withExt = query.endsWith('.md') ? query : `${query}.md`
  const byPath = notes.find((n) => n.path === withExt)
  if (byPath) return [byPath]
  const base = withExt.slice(0, -3).split('/').pop()!
  const byBase = notes.filter((n) => n.basename === base)
  if (byBase.length === 1) return byBase
  if (byBase.length > 1) {
    return `ambiguous anchor "${raw}", candidates:\n${byBase.map((n) => `  ${n.path}`).join('\n')}`
  }
  const close = closeMatches(base, notes)
  return `unknown anchor "${raw}"${close.length > 0 ? `, close matches:\n${close.map((p) => `  ${p}`).join('\n')}` : ''}`
}

function lastCommits(top: string, prefix: string, paths: string[]): Map<string, Commit> {
  const found = new Map<string, Commit>()
  const chunkSize = 500
  for (let i = 0; i < paths.length; i += chunkSize) {
    const chunk = paths.slice(i, i + chunkSize).map((p) => prefix + p)
    const out = git(top, [
      'log',
      '--format=%x01%cs%x09%h%x09%cI%x09%s',
      '--name-only',
      '--no-renames',
      '--',
      ...chunk,
    ])
    if (out === null) continue
    const wanted = new Set(chunk)
    let current: Commit | null = null
    for (const line of out.split('\n')) {
      if (line.startsWith('\x01')) {
        const [date, hash, iso, ...subject] = line.slice(1).split('\t')
        current = { date: date!, hash: hash!, iso: iso!, subject: subject.join('\t') }
        continue
      }
      if (line === '' || current === null || !wanted.has(line)) continue
      const rel = line.slice(prefix.length)
      if (!found.has(rel)) found.set(rel, current)
    }
  }
  return found
}

function dirtyStates(top: string, prefix: string): Map<string, GitState> {
  const out = git(top, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', prefix === '' ? '.' : prefix])
  const states = new Map<string, GitState>()
  if (out === null) return states
  const parts = out.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const item = parts[i]!
    if (item.length < 4) continue
    const xy = item.slice(0, 2)
    const path = item.slice(3)
    if (xy[0] === 'R' || xy[0] === 'C') i++
    if (!path.startsWith(prefix)) continue
    states.set(path.slice(prefix.length), xy === '??' ? 'untracked' : 'modified')
  }
  return states
}

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    vault: { type: 'string' },
    hops: { type: 'string', default: '1' },
    grep: { type: 'string', multiple: true, default: [] },
    help: { type: 'boolean', short: 'h' },
  },
})

if (values.help) {
  process.stdout.write(`${usage}\n`)
  process.exit(0)
}
if (!values.vault) fail(`--vault is required\n${usage}`)
if (positionals.length === 0) fail(`at least one anchor is required\n${usage}`)
const hops = Number(values.hops)
if (!Number.isInteger(hops) || hops < 0) fail(`--hops must be a non-negative integer, got "${values.hops}"`)
let patterns: RegExp[]
try {
  patterns = values.grep.map((p) => new RegExp(p, 'i'))
} catch (error) {
  fail(`invalid --grep regex: ${(error as Error).message}`)
}

const root = resolve(values.vault)
if (!existsSync(root) || !statSync(root).isDirectory()) fail(`vault root not found: ${root}`)

let modulePath: string
try {
  modulePath = Bun.resolveSync('vault-types', root)
} catch {
  fail(`vault-types is not installed for ${root} (expected node_modules/vault-types)`)
}
const vt = (await import(modulePath)) as VtModule
const vault = await vt.openVault({ root })
const notes = vault.findMany({ where: {} })

const anchors: VtNote[] = []
for (const raw of positionals) {
  const resolved = resolveAnchor(raw, root, notes)
  if (typeof resolved === 'string') {
    vault.close()
    fail(resolved, 1)
  }
  anchors.push(...resolved)
}

const out = new Map<string, Set<string>>()
const back = new Map<string, Set<string>>()
const byPath = new Map<string, VtNote>()
for (const note of notes) {
  byPath.set(note.path, note)
  for (const link of note.backlinks()) {
    if (link.field === 'body' || link.note.path === note.path) continue
    if (!out.has(link.note.path)) out.set(link.note.path, new Set())
    out.get(link.note.path)!.add(note.path)
    if (!back.has(note.path)) back.set(note.path, new Set())
    back.get(note.path)!.add(link.note.path)
  }
}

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

if (patterns.length > 0) {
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

const top = git(root, ['rev-parse', '--show-toplevel'])?.trim() ?? null
const prefix = top === null ? '' : (git(root, ['rev-parse', '--show-prefix'])?.trim() ?? '')
const paths = [...region.keys()].sort()
const commits = top === null ? new Map<string, Commit>() : lastCommits(top, prefix, paths)
const dirty = top === null ? new Map<string, GitState>() : dirtyStates(top, prefix)

const rows: Row[] = paths.map((path) => {
  const entry = region.get(path)!
  const mtime = statSync(join(root, path)).mtimeMs
  const commit = commits.get(path) ?? null
  const commitMs = commit ? Date.parse(commit.iso) : 0
  const state: GitState =
    top === null ? 'no-git' : (dirty.get(path) ?? (commit === null ? 'no-commit' : 'clean'))
  const dirs = (['anchor', 'out', 'back', 'grep'] as const).filter((d) => entry.dirs.has(d))
  return {
    path,
    type: scalar(entry.note.type),
    status: scalar(entry.note.data['status']),
    hop: `${entry.hop ?? '-'} ${dirs.join('+')}`,
    commit,
    mtime,
    updated: Math.max(commitMs, mtime),
    state,
  }
})
rows.sort((a, b) => b.updated - a.updated || a.path.localeCompare(b.path))
vault.close()

const lines: string[] = []
const snapshot = Date.now()
const count = (pred: (e: Entry) => boolean) => [...region.values()].filter(pred).length
lines.push(`# Vault region: ${positionals.join(', ')}`, '')
lines.push(`- vault: ${root}`)
if (top === null) {
  lines.push('- git: not a git repository')
} else {
  const branch = git(top, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() ?? '?'
  const head = git(top, ['log', '-1', '--format=%h %cI %s'])?.trim() ?? '(no commits)'
  lines.push(`- git: ${realpathSync(top)} (vault prefix: ${prefix === '' ? '.' : prefix})`)
  lines.push(`- HEAD: ${branch} ${head}`)
}
lines.push(`- snapshot: ${localIso(snapshot)}`)
const hopCounts = Array.from({ length: hops }, (_, i) => `hop${i + 1} ${count((e) => e.hop === i + 1)}`)
const grepOnly = count((e) => e.hop === null)
lines.push(
  `- notes: ${region.size} (anchors ${count((e) => e.hop === 0)}${hopCounts.map((h) => `, ${h}`).join('')}${patterns.length > 0 ? `, grep-only ${grepOnly}` : ''}) of ${notes.length} in vault`,
)
lines.push(`- params: hops ${hops}, frontmatter links only${patterns.length > 0 ? `, grep ${values.grep.map((g) => `/${g}/i`).join(' ')}` : ''}`)
lines.push('', '## Notes', '')
lines.push('| updated | path | type | status | hop/dir | last commit | subject | git |')
lines.push('|---|---|---|---|---|---|---|---|')
for (const r of rows) {
  lines.push(
    `| ${localDateTime(r.updated)} | ${cell(r.path)} | ${cell(r.type)} | ${cell(r.status)} | ${r.hop} | ${r.commit ? `${r.commit.date} ${r.commit.hash}` : '-'} | ${r.commit ? cell(truncate(r.commit.subject, 60)) : '-'} | ${r.state === 'clean' ? '' : r.state} |`,
  )
}

const groups = new Map<string, Row[]>()
for (const r of rows) {
  if (r.status === '') continue
  if (!groups.has(r.status)) groups.set(r.status, [])
  groups.get(r.status)!.push(r)
}
const rank = (s: string) => {
  const i = statusOrder.indexOf(s.toLowerCase())
  return i === -1 ? statusOrder.length : i
}
const statuses = [...groups.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
lines.push('', '## Status flags', '')
if (statuses.length === 0) lines.push('(no notes with a status)')
for (const status of statuses) {
  const group = groups.get(status)!
  lines.push(`### ${status} (${group.length})`, '')
  for (const r of group) lines.push(`- ${r.path} (${r.type || '-'}, ${localDateTime(r.updated)})`)
  lines.push('')
}
if (statuses.length > 0) lines.pop()

const dirtyRows = rows.filter((r) => r.state === 'modified' || r.state === 'untracked' || r.state === 'no-commit')
lines.push('', '## Dirty', '')
if (top === null) lines.push('(not a git repository)')
else if (dirtyRows.length === 0) lines.push('(none)')
for (const r of dirtyRows) lines.push(`- ${r.state}: ${r.path} (mtime ${localDateTime(r.mtime)})`)

process.stdout.write(`${lines.join('\n')}\n`)
