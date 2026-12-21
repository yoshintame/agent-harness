#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { parseCli, usageError } from './lib/cli.ts'
import { git, nonEmptyLines, nulFields, runGit } from './lib/git.ts'
import { bullets, cell, table } from './lib/md.ts'
import { writeReport } from './lib/report.ts'
import { DAY_MS, daysBetween, localDate } from './lib/time.ts'

type LandedVia = 'merged' | 'cherry' | 'squash' | 'content'
type Landed =
  | { kind: 'landed'; via: LandedVia }
  | { kind: 'empty' }
  | { kind: 'unlanded'; cherryPlus: number; cherryTotal: number; mergeBase: boolean }

type WorktreeState = 'registered' | 'prunable' | 'unregistered' | 'orphan'

interface Worktree {
  path: string
  head: string
  branch?: string
  state: WorktreeState
}

interface RefInfo {
  sha: string
  date: string
  track: string
  subject: string
}

interface BranchRow {
  name: string
  local?: string
  remote?: string
  tip: string
  date: string
  subject: string
  ahead: number
  behind: number
  landed: Landed
  pushed: string
  worktree?: string
}

interface WorktreeRow {
  wt: Worktree
  label: string
  tracked: number
  untracked: number
  landed?: Landed
  ahead: number
  matches: boolean
}

interface RepoOk {
  ok: true
  label: string
  path: string
  fetched: string
  defaultBranch: string
  localVsOrigin: string
  unpushed: string[]
  branches: BranchRow[]
  worktrees: WorktreeRow[]
  stashes: string[]
  log: Map<string, string[]>
}

interface RepoError {
  ok: false
  label: string
  path: string
  error: string
}

type RepoReport = RepoOk | RepoError

type FindingKind =
  | 'unlanded-branch'
  | 'cleanup-branch'
  | 'dirty-wt'
  | 'unlanded-wt'
  | 'cleanup-wt'
  | 'prunable'
  | 'orphan'
  | 'unregistered'
  | 'unpushed-default'
  | 'error'

interface Finding {
  kind: FindingKind
  inMatch: boolean
  text: string
}

interface Match {
  source: string
  re: RegExp
}

const PROG = 'code-region'
const USAGE = 'usage: code-region.ts --match <regex> [--match …] [--since YYYY-MM-DD] <abs repo path>…'
const DEFAULT_SINCE_DAYS = 90
const ON_BASE_LOOKBACK_DAYS = 60
const CONTENT_CHECK_MAX_FILES = 500
const SQUASH_PATHSPEC_MAX_FILES = 200
const SQUASH_LOG_MAX_COMMITS = 3000
const NAME_REV_CHUNK = 200
const LOG_ENTRIES_SHOWN = 40
const DEFAULT_BRANCH_CANDIDATES = ['main', 'develop', 'master']
const NEEDS_ATTENTION_HEADING = '## Needs attention'
const OUTSIDE_MATCH_HEADING = 'Outside the match (same repos):'
const now = new Date()

function matchesAny(regexes: readonly Match[], s: string): boolean {
  return regexes.some(({ re }) => re.test(s))
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  return (await runGit(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).code === 0
}

async function leftRight(cwd: string, left: string, right: string): Promise<[number, number]> {
  const out = await git(cwd, 'rev-list', '--left-right', '--count', `${left}...${right}`)
  const [l, r] = out.split(/\s+/).map(Number)
  return [l || 0, r || 0]
}

function isDirty(w: WorktreeRow): boolean {
  return w.tracked > 0 || w.untracked > 0
}

class Repo {
  private landedCache = new Map<string, Promise<Landed>>()
  private squashCache = new Map<string, Promise<Set<string>>>()
  private firstParentLine: Promise<Set<string>> | undefined

  constructor(
    readonly path: string,
    readonly base: string,
  ) {}

  landed(tip: string): Promise<Landed> {
    let p = this.landedCache.get(tip)
    if (!p) {
      p = this.computeLanded(tip)
      this.landedCache.set(tip, p)
    }
    return p
  }

  private baseFirstParents(): Promise<Set<string>> {
    this.firstParentLine ??= git(this.path, 'rev-list', '--first-parent', this.base).then((out) => new Set(nonEmptyLines(out)))
    return this.firstParentLine
  }

  private async computeLanded(tip: string): Promise<Landed> {
    const cwd = this.path
    if ((await runGit(cwd, ['merge-base', '--is-ancestor', tip, this.base])).code === 0) {
      return (await this.baseFirstParents()).has(tip) ? { kind: 'empty' } : { kind: 'landed', via: 'merged' }
    }
    const cherry = nonEmptyLines(await git(cwd, 'cherry', this.base, tip))
    const cherryPlus = cherry.filter((l) => l.startsWith('+')).length
    const unlanded = (mergeBase: boolean): Landed => ({ kind: 'unlanded', cherryPlus, cherryTotal: cherry.length, mergeBase })
    if (cherry.length > 0 && cherryPlus === 0) return { kind: 'landed', via: 'cherry' }
    const mb = await git(cwd, 'merge-base', this.base, tip)
    if (!mb) return unlanded(false)
    const files = nulFields(await git(cwd, 'diff', '--name-only', '-z', '--no-renames', mb, tip))
    if (files.length > 0) {
      const diff = (await runGit(cwd, ['diff', '--no-renames', '--full-index', '--binary', mb, tip])).out
      const own = (await runGit(cwd, ['patch-id', '--stable'], diff)).out.split(/\s+/)[0]
      if (own && (await this.squashIds(mb, files)).has(own)) return { kind: 'landed', via: 'squash' }
      if (files.length <= CONTENT_CHECK_MAX_FILES) {
        const same = await runGit(cwd, ['diff', '--quiet', '--no-renames', tip, this.base, '--', ...files])
        if (same.code === 0) return { kind: 'landed', via: 'content' }
      }
    }
    return unlanded(true)
  }

  private squashIds(mb: string, files: string[]): Promise<Set<string>> {
    const narrow = files.length <= SQUASH_PATHSPEC_MAX_FILES
    const key = `${mb}\0${narrow ? files.join('\0') : '*'}`
    let p = this.squashCache.get(key)
    if (!p) {
      p = (async () => {
        const pathspec = narrow ? ['--full-diff', '--', ...files] : []
        const log = (
          await runGit(this.path, [
            'log',
            '--no-merges',
            '--no-renames',
            '--full-index',
            '--binary',
            '-p',
            '--format=commit %H',
            `--max-count=${SQUASH_LOG_MAX_COMMITS}`,
            `${mb}..${this.base}`,
            ...pathspec,
          ])
        ).out
        const ids = nonEmptyLines((await runGit(this.path, ['patch-id', '--stable'], log)).out).map((l) => l.split(' ')[0]!)
        return new Set(ids)
      })()
      this.squashCache.set(key, p)
    }
    return p
  }
}

function parseWorktrees(out: string): Worktree[] {
  const result: Worktree[] = []
  for (const block of out.split('\n\n')) {
    const wt: Worktree = { path: '', head: '', state: 'registered' }
    let bare = false
    for (const line of nonEmptyLines(block)) {
      if (line.startsWith('worktree ')) wt.path = line.slice('worktree '.length)
      else if (line.startsWith('HEAD ')) wt.head = line.slice('HEAD '.length)
      else if (line.startsWith('branch ')) wt.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '')
      else if (line === 'bare') bare = true
      else if (line.startsWith('prunable')) wt.state = 'prunable'
    }
    if (wt.path && !bare) result.push(wt)
  }
  return result
}

function worktreeRoots(): string[] {
  const home = process.env.HOME ?? homedir()
  return [join(home, '.paseo', 'worktrees'), join(home, '.local', 'share', 'worktrees')]
}

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
  } catch {
    return []
  }
}

function readGitdir(dir: string): string | null {
  const dotgit = join(dir, '.git')
  try {
    if (!statSync(dotgit).isFile()) return null
    return resolve(dir, readFileSync(dotgit, 'utf8').trim().replace(/^gitdir:\s*/, ''))
  } catch {
    return null
  }
}

function unregisteredWorktrees(commonDir: string, registered: Set<string>): Worktree[] {
  const prefix = join(commonDir, 'worktrees') + '/'
  return worktreeRoots().flatMap((root) =>
    subdirs(root).flatMap((a) =>
      subdirs(join(root, a)).flatMap((b): Worktree[] => {
        const dir = join(root, a, b)
        const gitdir = readGitdir(dir)
        if (gitdir === null || !gitdir.startsWith(prefix) || registered.has(dir)) return []
        return [{ path: dir, head: '', state: existsSync(gitdir) ? 'unregistered' : 'orphan' }]
      }),
    ),
  )
}

async function detectDefault(cwd: string): Promise<string | undefined> {
  const sym = await git(cwd, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD')
  if (sym && (await refExists(cwd, sym))) return sym.replace(/^refs\/remotes\/origin\//, '')
  for (const name of DEFAULT_BRANCH_CANDIDATES) {
    if (await refExists(cwd, `refs/remotes/origin/${name}`)) return name
  }
  return undefined
}

function freshness(common: string): string {
  const fetchHead = join(common, 'FETCH_HEAD')
  if (!existsSync(fetchHead)) return 'never fetched'
  const m = statSync(fetchHead).mtime
  const days = daysBetween(m, now)
  return `${localDate(m)} ${m.toTimeString().slice(0, 5)} (${days === 0 ? 'today' : `${days}d ago`})`
}

async function localDefaultState(path: string, def: string, base: string) {
  if (!(await refExists(path, `refs/heads/${def}`))) return { localVsOrigin: `no local ${def}`, unpushed: [] }
  const [[behind, ahead], unpushed] = await Promise.all([
    leftRight(path, base, `refs/heads/${def}`),
    git(path, 'log', '--format=%cs %h %s', `${base}..refs/heads/${def}`),
  ])
  return {
    localVsOrigin: ahead === 0 && behind === 0 ? 'in sync' : `ahead ${ahead}, behind ${behind}`,
    unpushed: nonEmptyLines(unpushed),
  }
}

async function readRefs(path: string) {
  const out = await git(
    path,
    'for-each-ref',
    '--format=%(refname)%09%(objectname)%09%(committerdate:short)%09%(upstream:track)%09%(subject)',
    'refs/heads',
    'refs/remotes/origin',
  )
  const locals = new Map<string, RefInfo>()
  const remotes = new Map<string, RefInfo>()
  for (const line of nonEmptyLines(out)) {
    const [ref, sha, date, track, ...rest] = line.split('\t') as [string, string, string, string, ...string[]]
    const info = { sha, date, track, subject: rest.join('\t') }
    if (ref.startsWith('refs/heads/')) locals.set(ref.slice('refs/heads/'.length), info)
    else if (ref.startsWith('refs/remotes/origin/')) {
      const name = ref.slice('refs/remotes/origin/'.length)
      if (name !== 'HEAD') remotes.set(name, info)
    }
  }
  return { locals, remotes }
}

async function listWorktrees(path: string, common: string): Promise<Worktree[]> {
  const registered = parseWorktrees(await git(path, 'worktree', 'list', '--porcelain'))
  return [...registered, ...unregisteredWorktrees(common, new Set(registered.map((w) => w.path)))]
}

function pushedState(local: RefInfo | undefined, remote: RefInfo | undefined, ahead: (l: string, r: string) => Promise<[number, number]>) {
  if (local && remote) {
    if (local.sha === remote.sha) return Promise.resolve('in sync')
    return ahead(remote.sha, local.sha).then(([rb, la]) =>
      rb === 0 ? `local ahead ${la}` : la === 0 ? `local behind ${rb}` : `diverged +${la}/-${rb}`,
    )
  }
  if (local) return Promise.resolve(local.track === '[gone]' ? 'origin gone' : 'local only')
  return Promise.resolve('remote only')
}

async function branchRow(repo: Repo, name: string, local: RefInfo | undefined, remote: RefInfo | undefined, worktree: string | undefined): Promise<BranchRow> {
  const tips = [local, remote].filter((t, i, all): t is RefInfo => t !== undefined && all.findIndex((o) => o?.sha === t.sha) === i)
  const [evals, pushed] = await Promise.all([
    Promise.all(
      tips.map(async (info) => {
        const [[behind, ahead], landed] = await Promise.all([leftRight(repo.path, repo.base, info.sha), repo.landed(info.sha)])
        return { info, behind, ahead, landed }
      }),
    ),
    pushedState(local, remote, (l, r) => leftRight(repo.path, l, r)),
  ])
  const primary = evals.reduce((best, e) => (e.ahead > best.ahead ? e : best))
  const unlanded = [primary, ...evals].find((e) => e.landed.kind === 'unlanded')
  return {
    name,
    local: local?.sha,
    remote: remote?.sha,
    tip: primary.info.sha,
    date: primary.info.date,
    subject: primary.info.subject,
    ahead: primary.ahead,
    behind: primary.behind,
    landed: (unlanded ?? evals[0]!).landed,
    pushed,
    worktree,
  }
}

async function inspectBranches(repo: Repo, refs: Awaited<ReturnType<typeof readRefs>>, worktrees: Worktree[], def: string, regexes: readonly Match[]) {
  const wtByBranch = new Map(worktrees.flatMap((w) => (w.branch ? [[w.branch, w.path] as const] : [])))
  const names = [...new Set([...refs.locals.keys(), ...refs.remotes.keys()])].filter((n) => n !== def && matchesAny(regexes, n))
  const rows = await Promise.all(names.map((name) => branchRow(repo, name, refs.locals.get(name), refs.remotes.get(name), wtByBranch.get(name))))
  return rows.sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name))
}

async function worktreeRow(repo: Repo, wt: Worktree, regexes: readonly Match[]): Promise<WorktreeRow> {
  const outside = wt.state === 'unregistered' || wt.state === 'orphan'
  const label = outside ? '(unregistered)' : (wt.branch ?? `(detached ${wt.head.slice(0, 8)})`)
  const empty = { label, tracked: 0, untracked: 0, ahead: 0 }
  if (wt.state === 'orphan') return { wt, ...empty, matches: matchesAny(regexes, wt.path) }
  if (wt.state === 'prunable' || !existsSync(wt.path)) {
    return { wt: { ...wt, state: 'prunable' }, ...empty, matches: matchesAny(regexes, label) }
  }
  const [status, head, ownBranch] = await Promise.all([
    runGit(wt.path, ['status', '--porcelain']),
    wt.head ? Promise.resolve(wt.head) : git(wt.path, 'rev-parse', 'HEAD'),
    wt.branch ?? (outside ? git(wt.path, 'symbolic-ref', '--quiet', '--short', 'HEAD') : Promise.resolve('')),
  ])
  const st = nonEmptyLines(status.out)
  const untracked = st.filter((l) => l.startsWith('??')).length
  const [ahead, landed] = head
    ? await Promise.all([git(repo.path, 'rev-list', '--count', `${repo.base}..${head}`).then((n) => Number(n) || 0), repo.landed(head)])
    : [0, undefined]
  return {
    wt,
    label: outside ? `(unregistered) ${ownBranch || head.slice(0, 8)}` : label,
    tracked: st.length - untracked,
    untracked,
    landed,
    ahead,
    matches: matchesAny(regexes, ownBranch || label) || matchesAny(regexes, wt.path),
  }
}

async function inspectWorktrees(repo: Repo, worktrees: Worktree[], def: string, regexes: readonly Match[]) {
  const rows = await Promise.all(worktrees.map((wt) => worktreeRow(repo, wt, regexes)))
  return rows.filter(
    (r) =>
      r.matches ||
      isDirty(r) ||
      r.wt.state !== 'registered' ||
      (r.landed?.kind === 'unlanded' && r.wt.branch !== def),
  )
}

async function matchingStashes(path: string, regexes: readonly Match[]): Promise<string[]> {
  return nonEmptyLines(await git(path, 'stash', 'list', '--format=%gd%x09%cs%x09%gs'))
    .map((l) => l.split('\t'))
    .filter(([, , ...msg]) => matchesAny(regexes, msg.join('\t')))
    .map(([ref, date, ...msg]) => `${ref} ${date} ${msg.join('\t')}`)
}

async function matchingLog(path: string, regexes: readonly Match[], since: string, base: string, def: string) {
  const lookback = localDate(new Date(`${since}T00:00:00`).getTime() - ON_BASE_LOOKBACK_DAYS * DAY_MS)
  const [logOut, onBaseOut] = await Promise.all([
    git(path, 'log', '--branches', '--remotes', '--tags', `--since=${since}`, '--format=%H%x09%cs%x09%s'),
    git(path, 'rev-list', `--since=${lookback}`, base),
  ])
  const onBase = new Set(nonEmptyLines(onBaseOut))
  const matched = nonEmptyLines(logOut)
    .map((l) => {
      const [sha, date, ...s] = l.split('\t') as [string, string, ...string[]]
      return { sha, date, subject: s.join('\t') }
    })
    .filter((c) => matchesAny(regexes, c.subject))
  const offBase = [...new Set(matched.filter((c) => !onBase.has(c.sha)).map((c) => c.sha))]
  const chunks: string[][] = []
  for (let i = 0; i < offBase.length; i += NAME_REV_CHUNK) chunks.push(offBase.slice(i, i + NAME_REV_CHUNK))
  const named = await Promise.all(
    chunks.map((chunk) =>
      git(path, 'name-rev', '--name-only', '--exclude=refs/stash', '--exclude=refs/remotes/origin/HEAD', ...chunk).then(nonEmptyLines),
    ),
  )
  const where = new Map<string, string>()
  chunks.forEach((chunk, i) =>
    chunk.forEach((sha, j) => {
      const name = named[i]![j]
      if (name && name !== 'undefined') where.set(sha, name)
    }),
  )
  const log = new Map<string, string[]>()
  for (const { source, re } of regexes) {
    log.set(
      source,
      matched
        .filter((c) => re.test(c.subject))
        .map((c) => {
          const loc = onBase.has(c.sha)
            ? `on origin/${def}`
            : `NOT on origin/${def}${where.has(c.sha) ? ` (${where.get(c.sha)})` : ''}`
          return `${c.date} ${c.sha.slice(0, 8)} ${loc}: ${c.subject}`
        }),
    )
  }
  return log
}

async function inspect(path: string, regexes: readonly Match[], since: string): Promise<RepoReport> {
  const label = basename(path)
  const error = (message: string): RepoError => ({ ok: false, label, path, error: message })
  if (!existsSync(path)) return error('path does not exist')
  const common = await git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  if (!common) return error('not a git repository')
  const def = await detectDefault(path)
  if (!def) return error(`no origin default branch (origin/HEAD, ${DEFAULT_BRANCH_CANDIDATES.join(', ')})`)
  const base = `refs/remotes/origin/${def}`
  const repo = new Repo(path, base)

  const [localDefault, refs, worktreeList, stashes, log] = await Promise.all([
    localDefaultState(path, def, base),
    readRefs(path),
    listWorktrees(path, common),
    matchingStashes(path, regexes),
    matchingLog(path, regexes, since, base, def),
  ])
  const [branches, worktrees] = await Promise.all([
    inspectBranches(repo, refs, worktreeList, def, regexes),
    inspectWorktrees(repo, worktreeList, def, regexes),
  ])
  return { ok: true, label, path, fetched: freshness(common), defaultBranch: def, ...localDefault, branches, worktrees, stashes, log }
}

function landedText(l: Landed): string {
  if (l.kind === 'landed') return `yes (${l.via})`
  if (l.kind === 'empty') return 'no own commits'
  return `no (cherry +${l.cherryPlus}/${l.cherryTotal}${l.mergeBase ? '' : ', no merge base'})`
}

function worktreeLandedText(w: WorktreeRow): string {
  if (w.wt.state === 'orphan') return 'orphan dir: gitdir gone'
  if (w.wt.state === 'prunable') return 'missing dir (prunable)'
  if (!w.landed) return ''
  return `${landedText(w.landed)}${w.landed.kind === 'unlanded' ? `, +${w.ahead}` : ''}`
}

function sortedWorktrees(r: RepoOk): WorktreeRow[] {
  return [...r.worktrees].sort((a, b) => Number(b.matches) - Number(a.matches))
}

function branchFindings(r: RepoOk): Finding[] {
  const def = r.defaultBranch
  const dirtyPaths = new Set(r.worktrees.filter(isDirty).map((w) => w.wt.path))
  return r.branches.flatMap((b): Finding[] => {
    const where = `${b.worktree ? `, worktree ${b.worktree}` : ''}`
    if (b.landed.kind === 'unlanded') {
      const age = Math.max(0, daysBetween(new Date(`${b.date}T00:00:00`), now))
      return [
        {
          kind: 'unlanded-branch',
          inMatch: true,
          text: `${r.label}: branch \`${b.name}\` not landed — ${b.ahead} ahead of origin/${def}, last commit ${b.date} (${age}d ago), ${b.pushed}${where}`,
        },
      ]
    }
    if (!(b.local || b.worktree) || (b.worktree && dirtyPaths.has(b.worktree))) return []
    const state = b.landed.kind === 'landed' ? `landed (${b.landed.via})` : `has no own commits (at or behind origin/${def})`
    return [
      {
        kind: 'cleanup-branch',
        inMatch: true,
        text: `${r.label}: cleanup candidate — branch \`${b.name}\` ${state}, still present${b.local ? ' locally' : ''}${b.remote ? ' and on origin' : ''}${where}`,
      },
    ]
  })
}

function worktreeFindings(r: RepoOk): Finding[] {
  const def = r.defaultBranch
  const found: Finding[] = []
  const offDirty: string[] = []
  const offUnlanded: string[] = []
  const add = (kind: FindingKind, text: string) => found.push({ kind, inMatch: true, text: `${r.label}: ${text}` })
  for (const w of sortedWorktrees(r)) {
    const dirty = isDirty(w)
    const unlanded = w.landed?.kind === 'unlanded' && w.wt.branch !== def
    if (w.wt.state === 'prunable') add('prunable', `worktree ${w.wt.path} registered but directory missing (prunable)`)
    if (w.wt.state === 'orphan') {
      add('orphan', `orphan worktree dir ${w.wt.path} — its gitdir under this repo is gone, \`git worktree list\` does not see it`)
    } else if (w.wt.state === 'unregistered') {
      add('unregistered', `${w.wt.path} points to this repo but is not in \`git worktree list\``)
    }
    if (!w.matches) {
      if (dirty) offDirty.push(`${w.wt.path} (${w.label}: ${w.tracked} changed, ${w.untracked} untracked)`)
      if (unlanded) offUnlanded.push(`${w.label} +${w.ahead}`)
      continue
    }
    if (dirty) add('dirty-wt', `dirty worktree ${w.wt.path} (${w.label}) — ${w.tracked} changed, ${w.untracked} untracked`)
    const branchListed = r.branches.some((b) => b.name === w.wt.branch)
    if (branchListed || !w.landed || w.wt.branch === def) continue
    if (unlanded) add('unlanded-wt', `worktree ${w.wt.path} (${w.label}) not landed — ${w.ahead} ahead of origin/${def}`)
    else if (!dirty && w.wt.path !== r.path) {
      add('cleanup-wt', `cleanup candidate — worktree ${w.wt.path} (${w.label}) ${landedText(w.landed)}, clean`)
    }
  }
  if (offDirty.length > 0) {
    found.push({ kind: 'dirty-wt', inMatch: false, text: `${r.label}: ${offDirty.length} dirty worktree(s) — ${offDirty.join('; ')}` })
  }
  if (offUnlanded.length > 0) {
    found.push({
      kind: 'unlanded-wt',
      inMatch: false,
      text: `${r.label}: ${offUnlanded.length} worktree(s) with unlanded commits — ${offUnlanded.join(', ')}`,
    })
  }
  return found
}

function findings(r: RepoReport): Finding[] {
  if (!r.ok) return [{ kind: 'error', inMatch: true, text: `${r.label}: ${r.error}` }]
  const unpushed: Finding[] =
    r.unpushed.length > 0
      ? [
          {
            kind: 'unpushed-default',
            inMatch: true,
            text: `${r.label}: ${r.unpushed.length} unpushed commit(s) on local ${r.defaultBranch} — ${r.unpushed.join('; ')}`,
          },
        ]
      : []
  return [...unpushed, ...branchFindings(r), ...worktreeFindings(r)]
}

function renderFreshness(r: RepoOk): string[] {
  const def = r.defaultBranch
  const unpushed =
    r.unpushed.length > 0
      ? [`- UNPUSHED on local ${def} (${r.unpushed.length}):`, ...r.unpushed.map((u) => `  - ${u}`)]
      : [`- unpushed on local ${def}: none`]
  return [
    '### Freshness',
    '',
    `- FETCH_HEAD: ${r.fetched}`,
    `- default branch: ${def}`,
    `- local ${def} vs origin/${def}: ${r.localVsOrigin}`,
    ...unpushed,
  ]
}

function renderBranches(r: RepoOk): string[] {
  return [
    '### Branches',
    '',
    ...table(
      ['branch', 'last commit', `vs origin/${r.defaultBranch}`, 'landed', 'pushed', 'worktree'],
      r.branches.map((b) => [
        cell(b.name),
        `${b.date} ${b.tip.slice(0, 8)} ${cell(b.subject)}`,
        `+${b.ahead} -${b.behind}`,
        landedText(b.landed),
        b.pushed,
        b.worktree ?? '',
      ]),
    ),
  ]
}

function renderWorktrees(r: RepoOk): string[] {
  return [
    '### Worktrees',
    '',
    ...table(
      ['path', 'branch', 'in match', 'changed', 'untracked', 'landed'],
      sortedWorktrees(r).map((w) => [
        w.wt.path,
        cell(w.label),
        w.matches ? 'yes' : 'no',
        String(w.tracked),
        String(w.untracked),
        worktreeLandedText(w),
      ]),
    ),
  ]
}

function renderLog(r: RepoOk, since: string): string[] {
  const out = [`### Commits since ${since}`]
  for (const [source, entries] of r.log) {
    out.push('', `\`${source}\` — ${entries.length}`)
    if (entries.length > 0) out.push('')
    out.push(...entries.slice(0, LOG_ENTRIES_SHOWN).map((e) => `- ${e}`))
    if (entries.length > LOG_ENTRIES_SHOWN) out.push(`- … ${entries.length - LOG_ENTRIES_SHOWN} more`)
  }
  return out
}

function renderRepo(r: RepoReport, since: string): string[] {
  const head = [`## ${r.label}`, '', `Path: ${r.path}`]
  if (!r.ok) return [...head, '', `Error: ${r.error}`]
  return [
    ...head,
    '',
    ...renderFreshness(r),
    '',
    ...renderBranches(r),
    '',
    ...renderWorktrees(r),
    '',
    '### Stash',
    '',
    ...bullets(r.stashes),
    '',
    ...renderLog(r, since),
  ]
}

function renderAttention(found: readonly Finding[]): string[] {
  const inMatch = found.filter((f) => f.inMatch).map((f) => f.text)
  const outside = found.filter((f) => !f.inMatch).map((f) => f.text)
  const out = [NEEDS_ATTENTION_HEADING, '', ...bullets(inMatch)]
  if (outside.length > 0) out.push('', OUTSIDE_MATCH_HEADING, '', ...bullets(outside))
  return out
}

function render(reports: readonly RepoReport[], since: string, regexes: readonly Match[]): string {
  const out = [
    `# Code region — ${localDate(now)}`,
    '',
    `Match: ${regexes.map((r) => `\`${r.source}\``).join(', ')} (case-insensitive). Log since ${since}.`,
  ]
  for (const r of reports) out.push('', ...renderRepo(r, since))
  out.push('', ...renderAttention(reports.flatMap(findings)))
  return `${out.join('\n')}\n`
}

const { values, positionals } = parseCli(PROG, USAGE, {
  match: { type: 'string', multiple: true, default: [] },
  since: { type: 'string' },
})
if (values.match.length === 0) usageError(PROG, 'at least one --match is required', USAGE)
if (positionals.length === 0) usageError(PROG, 'at least one repo path is required', USAGE)
if (values.since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.since)) {
  usageError(PROG, `--since must be YYYY-MM-DD, got ${values.since}`, USAGE)
}
const since = values.since ?? localDate(now.getTime() - DEFAULT_SINCE_DAYS * DAY_MS)
const regexes: Match[] = values.match.map((source) => {
  try {
    return { source, re: new RegExp(source, 'i') }
  } catch (e) {
    return usageError(PROG, `bad regex ${source}: ${(e as Error).message}`, USAGE)
  }
})
const repos = positionals.map((p) => resolve(p))
const reports = await Promise.all(repos.map((p) => inspect(p, regexes, since)))
writeReport('code', render(reports, since, regexes))
