#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'

interface GitResult {
  code: number
  out: string
}

interface Landed {
  landed: boolean
  how: string
}

interface Worktree {
  path: string
  head: string
  branch?: string
  bare: boolean
  prunable: boolean
  unregistered?: boolean
  orphan?: boolean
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

interface RepoReport {
  label: string
  path: string
  error?: string
  fetched: string
  defaultBranch?: string
  localVsOrigin: string
  unpushed: string[]
  branches: BranchRow[]
  worktrees: WorktreeRow[]
  stashes: string[]
  log: Map<string, string[]>
}

const today = new Date()

function fail(message: string): never {
  process.stderr.write(`code-region: ${message}\n`)
  process.exit(2)
}

function parseArgs(argv: string[]) {
  const matches: string[] = []
  const repos: string[] = []
  let since: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--match') {
      const value = argv[++i]
      if (!value) fail('--match needs a value')
      matches.push(value)
    } else if (arg.startsWith('--match=')) {
      matches.push(arg.slice('--match='.length))
    } else if (arg === '--since') {
      since = argv[++i]
    } else if (arg.startsWith('--since=')) {
      since = arg.slice('--since='.length)
    } else if (arg === '-h' || arg === '--help') {
      process.stdout.write('usage: code-region.ts --match <regex> [--match …] [--since YYYY-MM-DD] <abs repo path>…\n')
      process.exit(0)
    } else if (arg.startsWith('-')) {
      fail(`unknown option ${arg}`)
    } else {
      repos.push(arg)
    }
  }
  if (matches.length === 0) fail('at least one --match is required')
  if (repos.length === 0) fail('at least one repo path is required')
  if (since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(since)) fail(`--since must be YYYY-MM-DD, got ${since}`)
  const sinceDate = since ?? isoDate(new Date(today.getTime() - 90 * 86400000))
  const regexes = matches.map((m) => {
    try {
      return { source: m, re: new RegExp(m, 'i') }
    } catch (e) {
      fail(`bad regex ${m}: ${(e as Error).message}`)
    }
  })
  return { regexes, repos: repos.map((r) => (isAbsolute(r) ? r : resolve(r))), since: sinceDate }
}

function isoDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function ageDays(date: string): number {
  return Math.max(0, Math.floor((today.getTime() - new Date(`${date}T00:00:00`).getTime()) / 86400000))
}

let running = 0
const queue: (() => void)[] = []
const limit = 12

async function acquire() {
  if (running < limit) {
    running++
    return
  }
  await new Promise<void>((r) => queue.push(r))
  running++
}

function release() {
  running--
  queue.shift()?.()
}

const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }

async function run(cwd: string, args: string[], stdin?: string): Promise<GitResult> {
  await acquire()
  try {
    const proc = Bun.spawn(['git', '--no-optional-locks', '-C', cwd, ...args], {
      env: gitEnv,
      stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    const code = await proc.exited
    return { code, out }
  } finally {
    release()
  }
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await run(cwd, args)
  return res.code === 0 ? res.out.trimEnd() : ''
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  return (await run(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).code === 0
}

async function leftRight(cwd: string, left: string, right: string): Promise<[number, number]> {
  const out = await git(cwd, 'rev-list', '--left-right', '--count', `${left}...${right}`)
  const [l, r] = out.split(/\s+/).map(Number)
  return [l || 0, r || 0]
}

function lines(s: string): string[] {
  return s.split('\n').filter((l) => l.length > 0)
}

function cell(s: string): string {
  return s.replaceAll('|', '\\|').replaceAll('\n', ' ')
}

function matchesAny(regexes: { re: RegExp }[], s: string): boolean {
  return regexes.some(({ re }) => re.test(s))
}

class Repo {
  landedCache = new Map<string, Promise<Landed>>()
  squashCache = new Map<string, Promise<Set<string>>>()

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

  private async computeLanded(tip: string): Promise<Landed> {
    const cwd = this.path
    if ((await run(cwd, ['merge-base', '--is-ancestor', tip, this.base])).code === 0) return { landed: true, how: 'merged' }
    const cherry = lines(await git(cwd, 'cherry', this.base, tip))
    const plus = cherry.filter((l) => l.startsWith('+')).length
    if (cherry.length > 0 && plus === 0) return { landed: true, how: 'cherry' }
    const mb = await git(cwd, 'merge-base', this.base, tip)
    if (!mb) return { landed: false, how: `cherry +${plus}/${cherry.length}, no merge base` }
    const files = lines(await git(cwd, 'diff', '--name-only', '--no-renames', mb, tip))
    if (files.length > 0) {
      const diff = (await run(cwd, ['diff', '--no-renames', '--full-index', '--binary', mb, tip])).out
      const own = (await run(cwd, ['patch-id', '--stable'], diff)).out.split(/\s+/)[0]
      if (own && (await this.squashIds(mb, files)).has(own)) return { landed: true, how: 'squash' }
      if (files.length <= 500) {
        const same = await run(cwd, ['diff', '--quiet', '--no-renames', tip, this.base, '--', ...files])
        if (same.code === 0) return { landed: true, how: 'content' }
      }
    }
    return { landed: false, how: `cherry +${plus}/${cherry.length}` }
  }

  private squashIds(mb: string, files: string[]): Promise<Set<string>> {
    const key = `${mb}\0${files.length <= 200 ? files.join('\0') : '*'}`
    let p = this.squashCache.get(key)
    if (!p) {
      p = (async () => {
        const pathspec = files.length <= 200 ? ['--full-diff', '--', ...files] : []
        const log = (
          await run(this.path, [
            'log',
            '--no-merges',
            '--no-renames',
            '--full-index',
            '--binary',
            '-p',
            '--format=commit %H',
            '--max-count=3000',
            `${mb}..${this.base}`,
            ...pathspec,
          ])
        ).out
        const ids = lines((await run(this.path, ['patch-id', '--stable'], log)).out).map((l) => l.split(' ')[0])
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
    const wt: Worktree = { path: '', head: '', bare: false, prunable: false }
    for (const line of lines(block)) {
      if (line.startsWith('worktree ')) wt.path = line.slice(9)
      else if (line.startsWith('HEAD ')) wt.head = line.slice(5)
      else if (line.startsWith('branch ')) wt.branch = line.slice(7).replace(/^refs\/heads\//, '')
      else if (line === 'bare') wt.bare = true
      else if (line.startsWith('prunable')) wt.prunable = true
    }
    if (wt.path) result.push(wt)
  }
  return result
}

function worktreeRoots(): string[] {
  const home = process.env.HOME ?? homedir()
  return [join(home, '.paseo', 'worktrees'), join(home, '.local', 'share', 'worktrees')]
}

function unregisteredWorktrees(commonDir: string, registered: Set<string>): Worktree[] {
  const found: Worktree[] = []
  const prefix = join(commonDir, 'worktrees') + '/'
  for (const root of worktreeRoots()) {
    if (!existsSync(root)) continue
    for (const a of safeReaddir(root)) {
      for (const b of safeReaddir(join(root, a))) {
        const dir = join(root, a, b)
        const dotgit = join(dir, '.git')
        let content: string
        try {
          if (!statSync(dotgit).isFile()) continue
          content = readFileSync(dotgit, 'utf8').trim()
        } catch {
          continue
        }
        const gitdir = content.replace(/^gitdir:\s*/, '')
        if (!gitdir.startsWith(prefix) || registered.has(dir)) continue
        found.push({ path: dir, head: '', bare: false, prunable: false, unregistered: true, orphan: !existsSync(gitdir) })
      }
    }
  }
  return found
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
  } catch {
    return []
  }
}

async function detectDefault(cwd: string): Promise<string | undefined> {
  const sym = await git(cwd, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD')
  if (sym) return sym.replace(/^refs\/remotes\/origin\//, '')
  for (const name of ['main', 'develop', 'master']) {
    if (await refExists(cwd, `refs/remotes/origin/${name}`)) return name
  }
  return undefined
}

async function inspect(path: string, regexes: { source: string; re: RegExp }[], since: string): Promise<RepoReport> {
  const report: RepoReport = {
    label: basename(path),
    path,
    fetched: '',
    localVsOrigin: '',
    unpushed: [],
    branches: [],
    worktrees: [],
    stashes: [],
    log: new Map(),
  }
  if (!existsSync(path)) return { ...report, error: 'path does not exist' }
  const common = await git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  if (!common) return { ...report, error: 'not a git repository' }

  const fetchHead = join(common, 'FETCH_HEAD')
  if (existsSync(fetchHead)) {
    const m = statSync(fetchHead).mtime
    const days = Math.floor((today.getTime() - m.getTime()) / 86400000)
    report.fetched = `${isoDate(m)} ${m.toTimeString().slice(0, 5)} (${days === 0 ? 'today' : `${days}d ago`})`
  } else {
    report.fetched = 'never fetched'
  }

  const def = await detectDefault(path)
  if (!def) return { ...report, error: 'no origin default branch (origin/HEAD, main, develop, master)' }
  report.defaultBranch = def
  const base = `refs/remotes/origin/${def}`
  const repo = new Repo(path, base)

  const hasLocalDefault = await refExists(path, `refs/heads/${def}`)
  if (hasLocalDefault) {
    const [behind, ahead] = await leftRight(path, base, `refs/heads/${def}`)
    report.localVsOrigin = ahead === 0 && behind === 0 ? 'in sync' : `ahead ${ahead}, behind ${behind}`
    report.unpushed = lines(
      await git(path, 'log', '--format=%cs %h %s', `${base}..refs/heads/${def}`),
    )
  } else {
    report.localVsOrigin = `no local ${def}`
  }

  const [refsOut, wtOut, stashOut] = await Promise.all([
    git(
      path,
      'for-each-ref',
      '--format=%(refname)%09%(objectname)%09%(committerdate:short)%09%(upstream)%09%(upstream:track)%09%(subject)',
      'refs/heads',
      'refs/remotes/origin',
    ),
    git(path, 'worktree', 'list', '--porcelain'),
    git(path, 'stash', 'list', '--format=%gd%x09%cs%x09%gs'),
  ])

  const worktrees = parseWorktrees(wtOut).filter((w) => !w.bare)
  worktrees.push(...unregisteredWorktrees(common, new Set(worktrees.map((w) => w.path))))
  const wtByBranch = new Map<string, string>()
  for (const w of worktrees) if (w.branch) wtByBranch.set(w.branch, w.path)

  interface RefInfo {
    sha: string
    date: string
    upstream: string
    track: string
    subject: string
  }
  const locals = new Map<string, RefInfo>()
  const remotes = new Map<string, RefInfo>()
  for (const line of lines(refsOut)) {
    const [ref, sha, date, upstream, track, ...rest] = line.split('\t')
    const info = { sha, date, upstream, track, subject: rest.join('\t') }
    if (ref.startsWith('refs/heads/')) locals.set(ref.slice(11), info)
    else if (ref.startsWith('refs/remotes/origin/')) {
      const name = ref.slice(20)
      if (name !== 'HEAD') remotes.set(name, info)
    }
  }

  const names = [...new Set([...locals.keys(), ...remotes.keys()])].filter(
    (n) => n !== def && matchesAny(regexes, n),
  )
  report.branches = await Promise.all(
    names.map(async (name): Promise<BranchRow> => {
      const local = locals.get(name)
      const remote = remotes.get(name)
      const tipInfo = (local ?? remote) as RefInfo
      const tip = tipInfo.sha
      const [[behind, ahead], landed] = await Promise.all([leftRight(path, base, tip), repo.landed(tip)])
      let pushed: string
      if (local && remote) {
        if (local.sha === remote.sha) pushed = 'in sync'
        else {
          const [rb, la] = await leftRight(path, remote.sha, local.sha)
          pushed = rb === 0 ? `local ahead ${la}` : la === 0 ? `local behind ${rb}` : `diverged +${la}/-${rb}`
        }
      } else if (local) {
        pushed = local.track === '[gone]' ? 'origin gone' : 'local only'
      } else {
        pushed = 'remote only'
      }
      return {
        name,
        local: local?.sha,
        remote: remote?.sha,
        tip,
        date: tipInfo.date,
        subject: tipInfo.subject,
        ahead,
        behind,
        landed,
        pushed,
        worktree: wtByBranch.get(name),
      }
    }),
  )
  report.branches.sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name))

  const wtRows = await Promise.all(
    worktrees.map(async (wt): Promise<WorktreeRow> => {
      const label = wt.unregistered
        ? '(unregistered)'
        : wt.branch ?? `(detached ${wt.head.slice(0, 8)})`
      if (wt.orphan) {
        return { wt, label, tracked: 0, untracked: 0, ahead: 0, matches: matchesAny(regexes, wt.path) }
      }
      if (wt.prunable || !existsSync(wt.path)) {
        return { wt: { ...wt, prunable: true }, label, tracked: 0, untracked: 0, ahead: 0, matches: matchesAny(regexes, label) }
      }
      const status = await run(wt.path, ['status', '--porcelain'])
      const st = lines(status.out)
      const untracked = st.filter((l) => l.startsWith('??')).length
      const tracked = st.length - untracked
      const head = wt.head || (await git(wt.path, 'rev-parse', 'HEAD'))
      const branch = wt.branch ?? (wt.unregistered ? await git(wt.path, 'symbolic-ref', '--quiet', '--short', 'HEAD') : '')
      const shown = wt.unregistered ? `(unregistered) ${branch || head.slice(0, 8)}` : label
      let ahead = 0
      let landed: Landed | undefined
      if (head) {
        ahead = Number(await git(path, 'rev-list', '--count', `${base}..${head}`)) || 0
        landed = await repo.landed(head)
      }
      return {
        wt,
        label: shown,
        tracked,
        untracked,
        landed,
        ahead,
        matches: matchesAny(regexes, branch || label) || matchesAny(regexes, wt.path),
      }
    }),
  )
  report.worktrees = wtRows.filter(
    (r) =>
      r.matches ||
      r.tracked > 0 ||
      r.untracked > 0 ||
      r.wt.prunable ||
      r.wt.unregistered ||
      (r.landed !== undefined && !r.landed.landed && r.wt.branch !== def),
  )

  report.stashes = lines(stashOut)
    .filter((l) => matchesAny(regexes, l.split('\t').slice(2).join('\t')))
    .map((l) => {
      const [ref, date, ...msg] = l.split('\t')
      return `${ref} ${date} ${msg.join('\t')}`
    })

  const [logOut, onBaseOut] = await Promise.all([
    git(path, 'log', '--branches', '--remotes', '--tags', `--since=${since}`, '--format=%H%x09%cs%x09%s'),
    git(path, 'rev-list', `--since=${isoDate(new Date(new Date(`${since}T00:00:00`).getTime() - 60 * 86400000))}`, base),
  ])
  const onBase = new Set(lines(onBaseOut))
  const commits = lines(logOut).map((l) => {
    const [sha, date, ...s] = l.split('\t')
    return { sha, date, subject: s.join('\t') }
  })
  const matched = commits.filter((c) => matchesAny(regexes, c.subject))
  const offBase = [...new Set(matched.filter((c) => !onBase.has(c.sha)).map((c) => c.sha))]
  const where = new Map<string, string>()
  for (let i = 0; i < offBase.length; i += 200) {
    const chunk = offBase.slice(i, i + 200)
    const names = lines(await git(path, 'name-rev', '--name-only', '--exclude=refs/stash', '--exclude=refs/remotes/origin/HEAD', ...chunk))
    chunk.forEach((sha, j) => {
      if (names[j] && names[j] !== 'undefined') where.set(sha, names[j])
    })
  }
  for (const { source, re } of regexes) {
    report.log.set(
      source,
      matched
        .filter((c) => re.test(c.subject))
        .map((c) => {
          const loc = onBase.has(c.sha) ? `on origin/${def}` : `NOT on origin/${def}${where.has(c.sha) ? ` (${where.get(c.sha)})` : ''}`
          return `${c.date} ${c.sha.slice(0, 8)} ${loc}: ${c.subject}`
        }),
    )
  }
  return report
}

function landedText(l: Landed): string {
  return l.landed ? `yes (${l.how})` : `no (${l.how})`
}

function render(reports: RepoReport[], since: string, regexes: { source: string }[]): string {
  const out: string[] = []
  out.push(`# Code region — ${isoDate(today)}`)
  out.push('')
  out.push(`Match: ${regexes.map((r) => `\`${r.source}\``).join(', ')} (case-insensitive). Log since ${since}.`)
  const attention: string[] = []
  const outside: string[] = []

  for (const r of reports) {
    out.push('')
    out.push(`## ${r.label}`)
    out.push('')
    out.push(`Path: ${r.path}`)
    if (r.error) {
      out.push('')
      out.push(`Error: ${r.error}`)
      attention.push(`${r.label}: ${r.error}`)
      continue
    }
    const def = r.defaultBranch as string
    out.push('')
    out.push('### Freshness')
    out.push('')
    out.push(`- FETCH_HEAD: ${r.fetched}`)
    out.push(`- default branch: ${def}`)
    out.push(`- local ${def} vs origin/${def}: ${r.localVsOrigin}`)
    if (r.unpushed.length > 0) {
      out.push(`- UNPUSHED on local ${def} (${r.unpushed.length}):`)
      for (const u of r.unpushed) out.push(`  - ${u}`)
      attention.push(`${r.label}: ${r.unpushed.length} unpushed commit(s) on local ${def} — ${r.unpushed.join('; ')}`)
    } else {
      out.push(`- unpushed on local ${def}: none`)
    }

    out.push('')
    out.push('### Branches')
    out.push('')
    if (r.branches.length === 0) out.push('none matching')
    else {
      out.push(`| branch | last commit | vs origin/${def} | landed | pushed | worktree |`)
      out.push('|---|---|---|---|---|---|')
      for (const b of r.branches) {
        out.push(
          `| ${cell(b.name)} | ${b.date} ${b.tip.slice(0, 8)} ${cell(b.subject)} | +${b.ahead} -${b.behind} | ${landedText(b.landed)} | ${b.pushed} | ${b.worktree ?? ''} |`,
        )
        if (!b.landed.landed) {
          attention.push(
            `${r.label}: branch \`${b.name}\` not landed — ${b.ahead} ahead of origin/${def}, last commit ${b.date} (${ageDays(b.date)}d ago), ${b.pushed}${b.worktree ? `, worktree ${b.worktree}` : ''}`,
          )
        } else if (b.local || b.worktree) {
          attention.push(
            `${r.label}: cleanup candidate — branch \`${b.name}\` landed (${b.landed.how}), still present${b.local ? ' locally' : ''}${b.remote ? ' and on origin' : ''}${b.worktree ? `, worktree ${b.worktree}` : ''}`,
          )
        }
      }
    }

    out.push('')
    out.push('### Worktrees')
    out.push('')
    if (r.worktrees.length === 0) out.push('none matching, dirty or unlanded')
    else {
      const rows = [...r.worktrees].sort((a, b) => Number(b.matches) - Number(a.matches))
      out.push('| path | branch | in match | changed | untracked | landed |')
      out.push('|---|---|---|---|---|---|')
      const offUnlanded: string[] = []
      const offDirty: string[] = []
      for (const w of rows) {
        const landed = w.wt.orphan ? 'orphan dir: gitdir gone' : w.wt.prunable ? 'missing dir (prunable)' : w.landed ? `${landedText(w.landed)}${w.landed.landed ? '' : `, +${w.ahead}`}` : ''
        out.push(`| ${w.wt.path} | ${cell(w.label)} | ${w.matches ? 'yes' : 'no'} | ${w.tracked} | ${w.untracked} | ${landed} |`)
        const branchListed = r.branches.some((b) => b.name === w.wt.branch)
        const dirty = w.tracked > 0 || w.untracked > 0
        const unlanded = !!w.landed && !w.landed.landed && w.wt.branch !== def
        if (w.wt.prunable) attention.push(`${r.label}: worktree ${w.wt.path} registered but directory missing (prunable)`)
        if (w.wt.orphan) attention.push(`${r.label}: orphan worktree dir ${w.wt.path} — its gitdir under this repo is gone, \`git worktree list\` does not see it`)
        else if (w.wt.unregistered) attention.push(`${r.label}: ${w.wt.path} points to this repo but is not in \`git worktree list\``)
        if (!w.matches) {
          if (dirty) offDirty.push(`${w.wt.path} (${w.label}: ${w.tracked} changed, ${w.untracked} untracked)`)
          if (unlanded) offUnlanded.push(`${w.label} +${w.ahead}`)
          continue
        }
        if (dirty) attention.push(`${r.label}: dirty worktree ${w.wt.path} (${w.label}) — ${w.tracked} changed, ${w.untracked} untracked`)
        if (branchListed || !w.landed || w.wt.branch === def) continue
        if (unlanded) attention.push(`${r.label}: worktree ${w.wt.path} (${w.label}) not landed — ${w.ahead} ahead of origin/${def}`)
        else if (!dirty && w.wt.path !== r.path) attention.push(`${r.label}: cleanup candidate — worktree ${w.wt.path} (${w.label}) landed (${w.landed.how}), clean`)
      }
      if (offDirty.length > 0) outside.push(`${r.label}: ${offDirty.length} dirty worktree(s) — ${offDirty.join('; ')}`)
      if (offUnlanded.length > 0) outside.push(`${r.label}: ${offUnlanded.length} worktree(s) with unlanded commits — ${offUnlanded.join(', ')}`)
    }

    out.push('')
    out.push('### Stash')
    out.push('')
    if (r.stashes.length === 0) out.push('none matching')
    else for (const s of r.stashes) out.push(`- ${s}`)

    out.push('')
    out.push(`### Commits since ${since}`)
    for (const [source, entries] of r.log) {
      out.push('')
      out.push(`\`${source}\` — ${entries.length}`)
      if (entries.length > 0) out.push('')
      for (const e of entries.slice(0, 40)) out.push(`- ${e}`)
      if (entries.length > 40) out.push(`- … ${entries.length - 40} more`)
    }
  }

  out.push('')
  out.push('## Needs attention')
  out.push('')
  if (attention.length === 0) out.push('nothing')
  else for (const a of attention) out.push(`- ${a}`)
  if (outside.length > 0) {
    out.push('')
    out.push('Outside the match (same repos):')
    out.push('')
    for (const o of outside) out.push(`- ${o}`)
  }
  return `${out.join('\n')}\n`
}

const { regexes, repos, since } = parseArgs(process.argv.slice(2))
const reports = await Promise.all(repos.map((p) => inspect(p, regexes, since)))
process.stdout.write(render(reports, since, regexes))
