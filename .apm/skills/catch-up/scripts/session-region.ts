#!/usr/bin/env bun
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { branchMatcher, createdBranches, outputMarker, writesBranch, type BranchMatcher, type OutputMarker } from './lib/branch-commands.ts'
import { fail, parseCli, usageError } from './lib/cli.ts'
import {
  handoffChains,
  isCancelledHandoff,
  isOpenHandoff,
  readHandoffs,
  type Handoff,
  type SessionRef,
} from './lib/handoffs.ts'
import { createLimiter } from './lib/limit.ts'
import { cell, EMPTY } from './lib/md.ts'
import { writeReport } from './lib/report.ts'
import { resumeOf } from './lib/resume.ts'
import { isoMinute } from './lib/time.ts'
import {
  bareTitleOf,
  blocksOf,
  classifyUser,
  parseRecord,
  speakerOf,
  statusOf,
  streamLines,
  toolResultText,
  TurnTracker,
  type Status,
  type TranscriptRecord,
  type TurnSummary,
} from './lib/transcript.ts'

const PROG = 'session-region'
const USAGE = 'usage: session-region.ts <substring>… [--branch <name>]… [--exclude <uuid>]… [--limit N]'
const HOME = process.env.HOME || homedir()
const PROJECTS = join(HOME, '.claude', 'projects')
const HANDOFF_ROOTS = [join(HOME, '.agents', 'handoffs'), join(HOME, '.claude', 'handoffs')]
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const PATH_RE = new RegExp(`^([^/]+)/(${UUID})(\\.jsonl$|/)`)
const EXCERPT_CHARS = 600
const CORE_PATH_HITS = 3
const CORE_DISTINCT_SUBSTRINGS = 2
const DEFAULT_LIMIT = 40
const META_READ_CONCURRENCY = 8
const RG_NO_MATCH = 1
const RG_PARTIAL_ERROR = 2
const RG_ERROR_EXCERPT = 500
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'NotebookEdit'])
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead'])
const PATH_FIELDS = ['file_path', 'notebook_path', 'path', 'pattern', 'glob', 'command']

const SESSIONS_HEADING = '## 1. Sessions'
const CHAINS_HEADING = '## 2. Handoff chains'
const OWNERS_HEADING = '## 3. Branch owners'
const UNFINISHED_HEADING = '## 4. Unfinished'

type Counts = { edits: number; writes: number; reads: number; bash: number; other: number; text: number; sub: number }
type BranchEvKind = 'create' | 'command' | 'commit' | 'inBranch' | 'mention' | 'output'
type BranchEv = { kind: BranchEvKind; ts: string }
type Hit = {
  counts: Counts
  first: string
  last: string
  seen: Set<string>
  branch: Map<string, BranchEv[]>
  matched: Set<string>
  pathHits: number
}
type PendingMarker = { hitId: string; branch: string; kind: OutputMarker; ts: string; toolUseId: string; file: string }
type Meta = TurnSummary & { id: string; dirs: string[]; exists: boolean; status: Status; bareTitle: string | null }
type RefState = 'done' | 'open' | 'unknown'
type ChainState = 'OPEN' | 'UNKNOWN' | 'closed'

interface Args {
  subs: string[]
  branches: string[]
  exclude: Set<string>
  limit: number
}

interface Scan {
  hits: Map<string, Hit>
}

interface ChainView {
  handoffs: Handoff[]
  leaves: SessionRef[]
  state: ChainState
  reasons: string[]
}

interface BranchRowView {
  id: string
  evs: BranchEv[]
  first: string
  last: string
  strongLast: string
  switchFrom?: { from: string | null; ts: string }
}

interface BranchView {
  branch: string
  rows: BranchRowView[]
  owner: { id: string; ts: string; why: string } | null
  lastToucher: { id: string; ts: string } | null
}

interface UnfinishedView {
  meta: Meta
  inRegion: boolean
  endsChains: number[]
  ownedBranches: string[]
  pickedUp: Handoff[]
  notes: string[]
}

interface Report {
  args: Args
  generated: string
  needDistinct: number
  hits: Map<string, Hit>
  metas: Map<string, Meta>
  core: Meta[]
  peripheral: { id: string; hit: Hit }[]
  chains: ChainView[]
  branches: BranchView[]
  unfinished: UnfinishedView[]
}

const OWNERSHIP_KINDS: ReadonlySet<BranchEvKind> = new Set(['create', 'commit', 'inBranch'])
const isOwnership = (e: BranchEv) => OWNERSHIP_KINDS.has(e.kind)
const CHAIN_RANK: Record<ChainState, number> = { OPEN: 0, UNKNOWN: 1, closed: 2 }
const STATUS_RANK: Record<Status, number> = { '🔴': 0, '🟡': 1, none: 2, '🟢': 3 }

function parseCommandLine(): Args {
  const { values, positionals } = parseCli(PROG, USAGE, {
    branch: { type: 'string', multiple: true, default: [] },
    exclude: { type: 'string', multiple: true, default: [] },
    limit: { type: 'string', default: String(DEFAULT_LIMIT) },
  })
  const limit = Number(values.limit)
  if (!Number.isInteger(limit) || limit <= 0) usageError(PROG, '--limit must be a positive integer', USAGE)
  if (positionals.length === 0 && values.branch.length === 0) usageError(PROG, 'need at least one substring or --branch', USAGE)
  return { subs: positionals, branches: values.branch, exclude: new Set(values.exclude.map((e) => e.toLowerCase())), limit }
}

function warn(message: string): void {
  process.stderr.write(`${PROG}: ${message}\n`)
}

function spawnRg(args: string[]) {
  try {
    return Bun.spawn(['rg', ...args], { stdout: 'pipe', stderr: 'pipe' })
  } catch {
    return fail(PROG, 'ripgrep (rg) is required')
  }
}

const RG_BASE_ARGS = ['-F', '--no-heading', '--with-filename', '--null', '--no-line-number', '--no-messages']

async function* rgLines(args: string[]): AsyncGenerator<{ path: string; body: string }> {
  const proc = spawnRg([...RG_BASE_ARGS, ...args])
  for await (const line of streamLines(proc.stdout)) {
    const nul = line.indexOf('\0')
    if (nul >= 0) yield { path: line.slice(0, nul), body: line.slice(nul + 1) }
  }
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
  if (code === RG_PARTIAL_ERROR) warn(`rg reported errors: ${err.slice(0, RG_ERROR_EXCERPT)}`)
  else if (code !== 0 && code !== RG_NO_MATCH) fail(PROG, `rg exited ${code}: ${err.slice(0, RG_ERROR_EXCERPT)}`)
}

function stringValues(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(stringValues)
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(stringValues)
  return []
}

class Scanner {
  readonly hits = new Map<string, Hit>()
  private readonly pending: PendingMarker[] = []
  private readonly bashCommands = new Map<string, string>()
  private readonly subsLower: string[]

  constructor(
    private readonly args: Args,
    private readonly branches: BranchMatcher,
  ) {
    this.subsLower = args.subs.map((s) => s.toLowerCase())
  }

  private matchedSubs(lower: string): string[] {
    return this.args.subs.filter((_, i) => lower.includes(this.subsLower[i]!))
  }

  private hitOf(id: string): Hit {
    let h = this.hits.get(id)
    if (!h) {
      h = {
        counts: { edits: 0, writes: 0, reads: 0, bash: 0, other: 0, text: 0, sub: 0 },
        first: '',
        last: '',
        seen: new Set(),
        branch: new Map(),
        matched: new Set(),
        pathHits: 0,
      }
      this.hits.set(id, h)
    }
    return h
  }

  private static addBranch(h: Hit, branch: string, ev: BranchEv) {
    const list = h.branch.get(branch) ?? []
    list.push(ev)
    h.branch.set(branch, list)
  }

  record(id: string, isSub: boolean, rec: TranscriptRecord, file: string) {
    const h = this.hitOf(id)
    const key = rec.uuid ?? `${rec.timestamp}|${JSON.stringify(rec.message ?? '').length}`
    if (h.seen.has(key)) return
    h.seen.add(key)
    const ts = rec.timestamp ?? ''
    let regionHit = false
    const bump = (k: keyof Counts, lower: string) => {
      const m = this.matchedSubs(lower)
      if (m.length === 0) return
      for (const x of m) h.matched.add(x)
      h.counts[k]++
      if (isSub) h.counts.sub++
      regionHit = true
    }
    const add = (branch: string, kind: BranchEvKind) => Scanner.addBranch(h, branch, { kind, ts })
    if (!isSub && typeof rec.gitBranch === 'string' && this.args.branches.includes(rec.gitBranch)) add(rec.gitBranch, 'inBranch')
    if (!isSub && typeof rec.cwd === 'string') {
      for (const b of this.branches.match(rec.cwd.toLowerCase())) if (rec.gitBranch !== b) add(b, 'inBranch')
    }
    if (rec.type === 'assistant') {
      for (const block of blocksOf(rec)) {
        if (block.type === 'tool_use') {
          const lower = JSON.stringify(block.input ?? {}).toLowerCase()
          const name = String(block.name ?? '')
          if (EDIT_TOOLS.has(name)) bump('edits', lower)
          else if (name === 'Write') bump('writes', lower)
          else if (READ_TOOLS.has(name)) bump('reads', lower)
          else if (name === 'Bash') bump('bash', lower)
          else bump('other', lower)
          const input = block.input ?? {}
          const pathish = PATH_FIELDS.map((k) => (typeof input[k] === 'string' ? input[k] : '')).join('\n').toLowerCase()
          if (this.matchedSubs(pathish).length > 0) h.pathHits++
          const cmd = typeof input['command'] === 'string' ? input['command'] : ''
          if (name === 'Bash' && cmd && block.id) this.bashCommands.set(block.id, cmd)
          const created = cmd ? createdBranches(cmd) : []
          for (const b of this.branches.match(stringValues(input).join('\n').toLowerCase())) {
            add(b, created.includes(b) ? 'create' : 'command')
          }
        } else if (block.type === 'text' && typeof block.text === 'string') {
          const lower = block.text.toLowerCase()
          bump('text', lower)
          for (const b of this.branches.match(lower)) add(b, 'mention')
        }
      }
    } else {
      for (const block of blocksOf(rec)) {
        if (block.type !== 'tool_result') continue
        const out = toolResultText(block)
        for (const b of this.branches.match(out.toLowerCase())) {
          const marker = outputMarker(out, b)
          if (marker && block.tool_use_id) {
            this.pending.push({ hitId: id, branch: b, kind: marker, ts, toolUseId: block.tool_use_id, file })
          } else add(b, 'output')
        }
      }
      const u = classifyUser(rec)
      if (u.kind === 'text' || u.kind === 'command') {
        const lower = u.text.toLowerCase()
        bump('text', lower)
        for (const b of this.branches.match(lower)) add(b, 'mention')
      }
    }
    if (regionHit) {
      if (ts && (!h.first || ts < h.first)) h.first = ts
      if (ts > h.last) h.last = ts
    }
  }

  async settleMarkers(): Promise<void> {
    const missing = this.pending.filter((p) => !this.bashCommands.has(p.toolUseId))
    if (missing.length > 0) {
      const ids = [...new Set(missing.map((p) => p.toolUseId))]
      const files = [...new Set(missing.map((p) => p.file))]
      const wanted = new Set(ids)
      for await (const { body } of rgLines([...ids.flatMap((id) => ['-e', `"id":"${id}"`]), ...files])) {
        const rec = parseRecord(body)
        if (rec?.type !== 'assistant') continue
        for (const block of blocksOf(rec)) {
          const cmd = block.input?.['command']
          if (block.type === 'tool_use' && block.name === 'Bash' && block.id && wanted.has(block.id) && typeof cmd === 'string') {
            this.bashCommands.set(block.id, cmd)
          }
        }
      }
    }
    for (const p of this.pending) {
      const cmd = this.bashCommands.get(p.toolUseId)
      const kind: BranchEvKind = cmd !== undefined && writesBranch(cmd) ? p.kind : 'output'
      Scanner.addBranch(this.hitOf(p.hitId), p.branch, { kind, ts: p.ts })
    }
  }
}

async function scan(args: Args, branches: BranchMatcher): Promise<Scan> {
  const scanner = new Scanner(args, branches)
  const patterns = [...new Set([...args.subs, ...branches.tokens])]
  const prefix = PROJECTS + '/'
  const lines = rgLines(['-i', '--no-ignore', '--hidden', '--glob', '*.jsonl', ...patterns.flatMap((p) => ['-e', p]), PROJECTS])
  for await (const { path, body } of lines) {
    if (!path.startsWith(prefix)) continue
    const m = path.slice(prefix.length).match(PATH_RE)
    if (!m) continue
    const id = m[2]!
    if (args.exclude.has(id)) continue
    const rec = parseRecord(body)
    if (rec === null || rec.type === 'custom-title') continue
    scanner.record(id, m[3] === '/', rec, path)
  }
  await scanner.settleMarkers()
  return { hits: scanner.hits }
}

let projectDirs: string[] | null = null

function dirsOf(id: string): string[] {
  projectDirs ??= existsSync(PROJECTS) ? readdirSync(PROJECTS).sort() : []
  return projectDirs.filter((d) => existsSync(join(PROJECTS, d, `${id}.jsonl`)))
}

async function readMeta(id: string, branches: ReadonlySet<string>): Promise<Meta> {
  const dirs = dirsOf(id)
  const tracker = new TurnTracker(branches)
  const meta = (summary: TurnSummary): Meta => ({
    ...summary,
    id,
    dirs,
    exists: dirs.length > 0,
    status: statusOf(summary.title),
    bareTitle: bareTitleOf(summary.title),
  })
  if (dirs.length === 0) return meta(tracker.summary())
  const file = dirs.map((d) => join(PROJECTS, d, `${id}.jsonl`)).sort((a, b) => statSync(b).size - statSync(a).size)[0]!
  try {
    for await (const line of streamLines(Bun.file(file).stream())) {
      const rec = parseRecord(line)
      if (rec) tracker.add(rec)
    }
  } catch (e) {
    warn(`cannot read ${file}: ${(e as Error).message}`)
  }
  return meta(tracker.summary())
}

function claudeIds(chains: readonly Handoff[][]): string[] {
  return chains.flat().flatMap((h) => [h.createdBy, ...h.consumedBy].filter((s) => s.kind === 'claude').map((s) => s.id))
}

async function loadMetas(ids: Iterable<string>, branches: ReadonlySet<string>): Promise<Map<string, Meta>> {
  const limit = createLimiter(META_READ_CONCURRENCY)
  const unique = [...new Set(ids)]
  const metas = await Promise.all(unique.map((id) => limit(() => readMeta(id, branches))))
  return new Map(metas.map((m) => [m.id, m]))
}

function refState(ref: SessionRef, metas: ReadonlyMap<string, Meta>): RefState {
  if (ref.kind !== 'claude') return 'unknown'
  return metas.get(ref.id)?.status === '🟢' ? 'done' : 'open'
}

function chainView(handoffs: Handoff[], metas: ReadonlyMap<string, Meta>, label: (s: SessionRef) => string): ChainView {
  const creators = new Set(handoffs.filter((h) => !isCancelledHandoff(h)).map((h) => h.createdBy.id))
  const leaves = new Map<string, SessionRef>()
  for (const h of handoffs) for (const c of h.consumedBy) if (!creators.has(c.id)) leaves.set(c.id, c)
  const leafList = [...leaves.values()]
  const openHandoffs = handoffs.filter(isOpenHandoff)
  const states = leafList.map((l) => refState(l, metas))
  const state: ChainState =
    openHandoffs.length > 0 || states.includes('open') ? 'OPEN' : states.includes('unknown') ? 'UNKNOWN' : 'closed'
  const reasons = [
    ...leafList.filter((_, i) => states[i] !== 'done').map((l) => `last link ${label(l)}`),
    ...openHandoffs.map((h) => `handoff \`${h.name}\` still open`),
  ]
  return { handoffs, leaves: leafList, state, reasons }
}

function branchView(branch: string, hits: ReadonlyMap<string, Hit>, metas: ReadonlyMap<string, Meta>): BranchView {
  const rows: BranchRowView[] = []
  for (const [id, h] of hits) {
    const evs = h.branch.get(branch)
    if (!evs?.length) continue
    const tss = evs.map((e) => e.ts).filter(Boolean).sort()
    const meta = metas.get(id)!
    const cutoff = meta.probe ? meta.lastWork : '￿'
    const strong = evs.filter((e) => isOwnership(e) && e.ts && e.ts <= cutoff).map((e) => e.ts).sort()
    rows.push({ id, evs, first: tss[0] ?? '', last: tss.at(-1) ?? '', strongLast: strong.at(-1) ?? '', switchFrom: meta.branchSwitches.get(branch) })
  }
  const earliest = (r: BranchRowView, kind: BranchEvKind) => r.evs.filter((e) => e.kind === kind).map((e) => e.ts).sort()[0] ?? ''
  const pick = (cands: { r: BranchRowView; ts: string }[], why: (r: BranchRowView) => string) => {
    const c = cands.filter((x) => x.ts).sort((x, y) => x.ts.localeCompare(y.ts))[0]
    return c ? { id: c.r.id, ts: c.ts, why: why(c.r) } : null
  }
  const owner =
    pick(rows.map((r) => ({ r, ts: earliest(r, 'create') })), () => 'explicit create/rename command') ??
    pick(
      rows.filter((r) => r.switchFrom?.from).map((r) => ({ r, ts: r.switchFrom!.ts })),
      (r) => `HEAD switched into it from \`${r.switchFrom!.from}\``,
    ) ??
    pick(rows.map((r) => ({ r, ts: earliest(r, 'inBranch') })), () => 'earliest session working in it') ??
    pick(rows.map((r) => ({ r, ts: earliest(r, 'commit') })), () => 'earliest session committing to it')
  const toucher = [...rows].sort((x, y) => y.strongLast.localeCompare(x.strongLast))[0]
  rows.sort((x, y) => y.last.localeCompare(x.last))
  return {
    branch,
    rows,
    owner,
    lastToucher: toucher?.strongLast ? { id: toucher.id, ts: toucher.strongLast } : null,
  }
}

function sessionLabel(metas: ReadonlyMap<string, Meta>, exclude: ReadonlySet<string>) {
  return (s: SessionRef): string => {
    if (s.kind !== 'claude') return `${s.id.slice(0, 8)} ${s.kind} (unknown)`
    const excluded = exclude.has(s.id) ? ' [excluded]' : ''
    const m = metas.get(s.id)
    if (!m || !m.exists) return `${s.id.slice(0, 8)} (no transcript)${excluded}`
    return `${s.id.slice(0, 8)} ${m.status}${m.bareTitle ? ` «${m.bareTitle}»` : ''}${excluded}`
  }
}

async function buildReport(args: Args): Promise<Report> {
  const matcher = branchMatcher(args.branches)
  const { hits } = await scan(args, matcher)
  const needDistinct = Math.min(CORE_DISTINCT_SUBSTRINGS, args.subs.length)
  const isCore = (h: Hit) =>
    [...h.branch.values()].some((evs) => evs.some(isOwnership)) ||
    (h.last !== '' && (h.matched.size >= needDistinct || h.pathHits >= CORE_PATH_HITS))
  const regionIds = [...hits].filter(([, h]) => isCore(h)).map(([id]) => id)
  const regionSet = new Set(regionIds)
  const subsLower = args.subs.map((s) => s.toLowerCase())

  const handoffs = readHandoffs(HANDOFF_ROOTS, warn)
  const seeds = handoffs.filter(
    (h) =>
      subsLower.filter((s) => h.text.includes(s)).length >= Math.max(1, needDistinct) ||
      matcher.match(h.text).length > 0 ||
      regionSet.has(h.createdBy.id) ||
      h.consumedBy.some((c) => regionSet.has(c.id)),
  )
  const chainHandoffs = handoffChains(handoffs, seeds)
  const branchRowIds = [...hits].filter(([, h]) => args.branches.some((b) => h.branch.get(b)?.length)).map(([id]) => id)
  const metas = await loadMetas([...regionIds, ...claudeIds(chainHandoffs), ...branchRowIds], new Set(args.branches))
  const label = sessionLabel(metas, args.exclude)

  const chains = chainHandoffs
    .map((hs) => chainView(hs, metas, label))
    .sort((a, b) => CHAIN_RANK[a.state] - CHAIN_RANK[b.state] || b.handoffs.at(-1)!.createdAt.localeCompare(a.handoffs.at(-1)!.createdAt))

  const notes = new Map<string, string[]>()
  for (const h of chains.flatMap((c) => c.handoffs)) {
    const continued = h.consumedBy.filter((c) => refState(c, metas) !== 'done')
    if (continued.length === 0 && !isOpenHandoff(h)) continue
    const list = notes.get(h.createdBy.id) ?? []
    list.push(isOpenHandoff(h) ? `handoff \`${h.name}\` still open` : `continued by ${continued.map(label).join(', ')} via \`${h.name}\``)
    notes.set(h.createdBy.id, list)
  }
  const chained = new Set(chains.flatMap((c) => c.handoffs))
  const unfinished = [...new Set([...regionIds, ...claudeIds(chainHandoffs)])]
    .filter((id) => !args.exclude.has(id))
    .map((id) => metas.get(id)!)
    .filter((m) => m.exists && (m.status !== '🟢' || notes.has(m.id)))
    .sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.lastWork.localeCompare(a.lastWork))
    .map(
      (meta): UnfinishedView => ({
        meta,
        inRegion: regionSet.has(meta.id),
        endsChains: chains.flatMap((c, i) => (c.state === 'OPEN' && c.leaves.some((l) => l.id === meta.id) ? [i + 1] : [])),
        ownedBranches: args.branches.filter((b) => hits.get(meta.id)?.branch.get(b)?.some(isOwnership)),
        pickedUp: [...chained].filter((h) => h.consumedBy.some((c) => c.id === meta.id)),
        notes: notes.get(meta.id) ?? [],
      }),
    )

  return {
    args,
    generated: new Date().toISOString(),
    needDistinct,
    hits,
    metas,
    core: regionIds.map((id) => metas.get(id)!).sort((a, b) => b.lastWork.localeCompare(a.lastWork)),
    peripheral: [...hits]
      .filter(([, h]) => h.last && !isCore(h))
      .map(([id, hit]) => ({ id, hit }))
      .sort((a, b) => b.hit.last.localeCompare(a.hit.last)),
    chains,
    branches: args.branches.map((b) => branchView(b, hits, metas)),
    unfinished,
  }
}

function more(total: number, limit: number): string[] {
  return total > limit ? [`… and ${total - limit} more (raise --limit)`] : []
}

function renderSessions(r: Report): string[] {
  const { limit } = r.args
  const out = [
    SESSIONS_HEADING,
    `core = matched ≥${r.needDistinct} distinct substrings, ≥${CORE_PATH_HITS} hits in paths/commands/patterns, or works in a --branch; the rest is listed under "Peripheral".`,
    '',
  ]
  if (r.core.length === 0) out.push(EMPTY)
  else {
    out.push(
      '| session | title | status | jsonl dirs | first | last work | touched | edits/writes/reads/bash/other/text (sub) | matched | last speaker |',
      '|---|---|---|---|---|---|---|---|---|---|',
    )
    for (const m of r.core.slice(0, limit)) {
      const h = r.hits.get(m.id)!
      const c = h.counts
      const touched = m.probe ? `${isoMinute(m.touched)} (/${m.probe.name})` : isoMinute(m.touched)
      out.push(
        `| ${m.id} | ${cell(m.title ?? '')} | ${m.status} | ${cell(m.dirs.join('<br>') || '(missing)')} | ${isoMinute(m.first)} | ${isoMinute(m.lastWork)} | ${touched} | ${c.edits}/${c.writes}/${c.reads}/${c.bash}/${c.other}/${c.text} (${c.sub}) | ${cell([...h.matched].join(', '))}${h.pathHits ? ` · path ${h.pathHits}` : ''} | ${speakerOf(m)} |`,
      )
    }
    out.push(...more(r.core.length, limit))
  }
  out.push('')
  if (r.peripheral.length > 0) {
    out.push(`### Peripheral (${r.peripheral.length}: one substring, few path hits — likely incidental)`)
    for (const { id, hit } of r.peripheral.slice(0, limit)) {
      const c = hit.counts
      out.push(`- ${id} · last hit ${isoMinute(hit.last)} · ${[...hit.matched].join(', ')} · ${c.edits}/${c.writes}/${c.reads}/${c.bash}/${c.other}/${c.text}`)
    }
    out.push(...more(r.peripheral.length, limit), '')
  }
  return out
}

function renderChains(r: Report, label: (s: SessionRef) => string): string[] {
  const out = [CHAINS_HEADING]
  if (r.chains.length === 0) out.push(EMPTY)
  r.chains.forEach((ch, i) => {
    out.push(`### Chain ${i + 1} — ${ch.state}`)
    for (const h of ch.handoffs) {
      const consumers = h.consumedBy.length ? h.consumedBy.map(label).join(', ') : '(nobody)'
      out.push(`- ${label(h.createdBy)} → \`${h.name}\` (${h.status}, ${isoMinute(h.createdAt)}) → ${consumers}`, `  - ${h.path}`)
    }
    if (ch.state !== 'closed' && ch.reasons.length > 0) out.push(`- ${ch.state} because: ${ch.reasons.join('; ')}`)
  })
  out.push('')
  return out
}

function renderBranchOwners(r: Report, label: (s: SessionRef) => string): string[] {
  const out = [OWNERS_HEADING]
  if (r.branches.length === 0) out.push('(no --branch given)')
  const claude = (id: string) => label({ kind: 'claude', id })
  for (const b of r.branches) {
    out.push(`### \`${b.branch}\``)
    if (b.rows.length === 0) {
      out.push('(no session mentions it)')
      continue
    }
    if (b.owner) out.push(`- created by: ${claude(b.owner.id)} at ${isoMinute(b.owner.ts)} — ${b.owner.why}`)
    else {
      const weak = [...b.rows].sort((x, y) => x.first.localeCompare(y.first)).map((row) => `${claude(row.id)} at ${isoMinute(row.first)}`)
      out.push('- owner: not found', `- weak mentions only: ${weak.join(', ')}`)
    }
    if (b.lastToucher) out.push(`- touched last: ${claude(b.lastToucher.id)} at ${isoMinute(b.lastToucher.ts)} (probe turns ignored)`)
    out.push(
      '',
      '| session | title | create | in-branch records | commits | commands | mentions | output-only | first | last |',
      '|---|---|---|---|---|---|---|---|---|---|',
    )
    for (const row of b.rows) {
      const n = (k: BranchEvKind) => row.evs.filter((e) => e.kind === k).length
      const m = r.metas.get(row.id)!
      out.push(
        `| ${row.id} | ${cell(m.title ?? m.status)} | ${n('create')} | ${n('inBranch')} | ${n('commit')} | ${n('command')} | ${n('mention')} | ${n('output')} | ${isoMinute(row.first)} | ${isoMinute(row.last)} |`,
      )
    }
    out.push('')
  }
  return out
}

function renderUnfinished(r: Report, label: (s: SessionRef) => string): string[] {
  const out = [UNFINISHED_HEADING]
  if (r.unfinished.length === 0) out.push(EMPTY)
  for (const u of r.unfinished.slice(0, r.args.limit)) {
    const m = u.meta
    out.push(`### ${m.title ?? `${m.status} (untitled)`} — ${m.id}`)
    out.push(`- last work: ${isoMinute(m.lastWork)}${m.probe ? ` · touched: ${isoMinute(m.touched)} (/${m.probe.name})` : ''} · last speaker: ${speakerOf(m)}`)
    if (!u.inRegion) out.push('- in region only through a handoff chain')
    if (u.endsChains.length > 0) out.push(`- last link of OPEN ${u.endsChains.map((n) => `Chain ${n}`).join(', ')}`)
    if (u.ownedBranches.length > 0) out.push(`- worked in branch: ${u.ownedBranches.map((b) => `\`${b}\``).join(', ')}`)
    if (u.pickedUp.length > 0) out.push(`- picked up: ${u.pickedUp.map((h) => `\`${h.name}\` from ${label(h.createdBy)}`).join(', ')}`)
    out.push(...u.notes.map((n) => `- ${n}`))
    const resume = resumeOf(m)
    out.push(`- resume: \`${resume.primary}\``, ...resume.others.map((o) => `  - also: \`${o}\``))
    if (m.lastAsstText) {
      const t = m.lastAsstText.length > EXCERPT_CHARS ? '…' + m.lastAsstText.slice(-EXCERPT_CHARS) : m.lastAsstText
      out.push(...t.split('\n').map((l) => `> ${l}`))
    }
    out.push('')
  }
  out.push(...more(r.unfinished.length, r.args.limit))
  return out
}

function render(r: Report): string {
  const label = sessionLabel(r.metas, r.args.exclude)
  const shown = [...r.args.subs, ...r.args.branches.map((b) => `--branch ${b}`)].join(', ')
  const head = [
    `# Session region: ${shown}`,
    `generated: ${r.generated} · times UTC · excluded: ${[...r.args.exclude].join(', ') || 'none'}`,
    '`last work` ignores trailing probe turns (/session-status, /catch-up, /rename …); `touched` is the last record of any kind.',
    '',
  ]
  const body = [...head, ...renderSessions(r), ...renderChains(r, label), ...renderBranchOwners(r, label), ...renderUnfinished(r, label)]
  return body.map((line) => `${line}\n`).join('')
}

const report = await buildReport(parseCommandLine())
writeReport(report.args.branches.length > 0 ? 'branches' : 'sessions', render(report))
