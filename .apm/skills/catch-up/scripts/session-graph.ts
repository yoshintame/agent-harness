#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fail, parseCli, usageError } from './lib/cli.ts'
import { handoffsBySession, readHandoffs, type Handoff } from './lib/handoffs.ts'
import { contentKey, forkTree, isFork, keyTs, recordKey, sharedPrefix, textKey, type ForkSession } from './lib/forks.ts'
import { createLimiter } from './lib/limit.ts'
import { truncate } from './lib/md.ts'
import { paseoTitles } from './lib/paseo.ts'
import { fishQuote, resumeOf } from './lib/resume.ts'
import { spawnRg } from './lib/rg.ts'
import { DAY_MS } from './lib/time.ts'
import {
  bareTitleOf,
  classifyNotice,
  classifyUser,
  commandOf,
  hasAgentTrailer,
  IMAGE_TEXT,
  isPeerMessage,
  isProbeCommand,
  NO_RESPONSE,
  parseRecord,
  statusOf,
  streamLines,
  TurnTracker,
  type Status,
} from './lib/transcript.ts'

const PROG = 'session-graph'
const USAGE =
  'usage: session-graph.ts <session-id|prefix>… [--expand [--depth N]] [--summaries <json>] [--current <id>] [--title <text>]'
const HOME = process.env.HOME || homedir()
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude')
const CODEX_HOME = process.env.CODEX_HOME || join(HOME, '.codex')
const PASEO_HOME = process.env.PASEO_HOME || join(HOME, '.paseo')
const PROJECTS = join(CLAUDE_DIR, 'projects')
const CODEX_ROOTS = [join(CODEX_HOME, 'sessions'), join(CODEX_HOME, 'archived_sessions')]
const CODEX_INDEX = join(CODEX_HOME, 'session_index.jsonl')
const PASEO_AGENTS = join(PASEO_HOME, 'agents')
const HANDOFF_ROOTS = [join(HOME, '.agents', 'handoffs'), join(CLAUDE_DIR, 'handoffs')]
const TEMPLATE = fileURLToPath(new URL('../assets/session-graph.html', import.meta.url))
const PLACEHOLDER_RE = /__DATA__|__SUMMARIES__/g
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const CLAUDE_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/
const DEFAULT_TITLE = 'Сессии'
const DEFAULT_DEPTH = 1
const WORK_GAP_MS = 2 * DAY_MS
const MINUTE_MS = 60_000
const CLOSING_COMMANDS: ReadonlySet<string> = new Set(['done', 'paused'])
const DEV_PREFIX = 'dev-'
const CODEX_CONTEXT_TEXT = [/^# AGENTS\.md instructions/, /^<(environment_context|skill|user_instructions|recommended_plugins)>/]
const CODEX_NOTICE_TEXT = [/^<(turn_aborted|subagent_notification|paseo-system)\b/, /^Agent [0-9a-f-]{36} .*\b(finished|errored)\./]
const CODEX_GUARDIAN_SOURCE = 'guardian_review'
const CODEX_IMAGE = 'input_image'
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const USER_TEXT_CHARS = 220
const HEADING_CHARS = 160
const READ_CONCURRENCY = 8
const RG_NO_MATCH = 1
const PROJECT_FILE_DEPTH = 2
const EARLY_KEYS = 3
const PRIVATE_DIR = 0o700
const PRIVATE_FILE = 0o600
const SUMMARY_FIELDS = ['start', 'done', 'end', 'fork'] as const
const CODEX_SERVICE_ITEMS: ReadonlySet<string> = new Set(['additional_tools', 'configuration_update', 'compaction', 'agent_message', 'reasoning'])
const STATUS_NAMES: Record<Status, string> = { '🟢': 'done', '🔴': 'active', '🟡': 'paused', none: 'unknown' }

type Provider = 'claude' | 'codex'
type Summary = Partial<Record<(typeof SUMMARY_FIELDS)[number], string>> & { unverified?: boolean; checkedThrough?: string }

interface Args {
  ids: string[]
  expand: boolean
  depth: number
  summaries: string | undefined
  current: string | undefined
  title: string
}

interface Located {
  id: string
  provider: Provider
  dirs: string[]
  file: string
}

interface GraphNode {
  id: string
  short: string
  provider: Provider
  title: string
  status: string
  paseoTitle?: string
  start: string
  created?: string
  file: string
  lastWork: string | null
  segments: Segment[]
  closedAt?: string
  closedBy?: string
  touched: string
  cwd: string
  firstUser: string
  lastUser: string
  lastUserAt: string | null
  resume: string
  resumeCwd: string
  resumeUnknownDirs?: string[]
}

interface Session extends ForkSession {
  node: GraphNode
  owners: number
}

interface Consumer {
  session: string
  at: string | null
}

interface GraphHandoff {
  file: string
  path: string
  from: string
  consumers: Consumer[]
  created: string
  status: string
  heading: string
}

function warn(message: string): void {
  process.stderr.write(`${PROG}: ${message}\n`)
}

function parseCommandLine(): Args {
  const { values, positionals } = parseCli(PROG, USAGE, {
    expand: { type: 'boolean', default: false },
    depth: { type: 'string', default: String(DEFAULT_DEPTH) },
    summaries: { type: 'string' },
    current: { type: 'string' },
    title: { type: 'string', default: DEFAULT_TITLE },
  })
  if (positionals.length === 0) usageError(PROG, 'need at least one session id', USAGE)
  if (!/^\d+$/.test(values.depth)) usageError(PROG, `--depth must be a non-negative integer, got ${values.depth}`, USAGE)
  return { ids: positionals, expand: values.expand, depth: Number(values.depth), summaries: values.summaries, current: values.current, title: values.title }
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function largest(files: readonly string[]): string {
  return [...files].sort((a, b) => statSync(b).size - statSync(a).size)[0]!
}

function indexSessions(): Map<string, Located> {
  const claude = new Map<string, string[]>()
  for (const dir of listDir(PROJECTS).sort()) {
    for (const f of listDir(join(PROJECTS, dir))) {
      const id = f.match(CLAUDE_FILE_RE)?.[1]
      if (id) claude.set(id, [...(claude.get(id) ?? []), dir])
    }
  }
  const out = new Map<string, Located>()
  for (const [id, dirs] of claude) {
    out.set(id, { id, provider: 'claude', dirs, file: largest(dirs.map((d) => join(PROJECTS, d, `${id}.jsonl`))) })
  }
  const codex = new Map<string, string[]>()
  for (const root of CODEX_ROOTS) {
    if (!existsSync(root)) continue
    for (const rel of new Bun.Glob('**/*.jsonl').scanSync({ cwd: root })) {
      const id = basename(rel).match(UUID_RE)?.at(-1)
      if (id && !out.has(id)) codex.set(id, [...(codex.get(id) ?? []), join(root, rel)])
    }
  }
  for (const [id, files] of codex) out.set(id, { id, provider: 'codex', dirs: [], file: largest(files) })
  return out
}

function resolveId(index: ReadonlyMap<string, Located>, raw: string): Located {
  const prefix = raw.toLowerCase().replace(/^(claude|codex):/, '')
  const exact = index.get(prefix)
  if (exact) return exact
  const hits = [...index.keys()].filter((id) => id.startsWith(prefix))
  if (hits.length === 0) return fail(PROG, `no Claude or Codex session matches ${raw}`)
  if (hits.length > 1) return fail(PROG, `${raw} is ambiguous: ${hits.slice(0, 5).join(', ')}${hits.length > 5 ? ', …' : ''}`)
  return index.get(hits[0]!)!
}

function stripTags(text: string): string {
  return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

function cleanUserText(text: string): string {
  return truncate(stripTags(text), USER_TEXT_CHARS)
}

function closingName(command: string | undefined): string | null {
  if (command === undefined) return null
  const bare = command.startsWith(DEV_PREFIX) ? command.slice(DEV_PREFIX.length) : command
  return CLOSING_COMMANDS.has(bare) ? bare : null
}

interface Segment {
  start: string
  end: string
}

interface WorkSpan {
  lastWork: string | null
  segments: Segment[]
  closedAt?: string
  closedBy?: string
}

function segmentsOf(times: readonly string[]): Segment[] {
  const out: Segment[] = []
  for (const ts of [...times].sort()) {
    const last = out.at(-1)
    if (last && Date.parse(ts) - Date.parse(last.end) <= WORK_GAP_MS) last.end = ts
    else out.push({ start: ts, end: ts })
  }
  return out
}

function withStart(segments: Segment[], start: string): Segment[] {
  const first = segments[0]
  if (first && start && start < first.start && Date.parse(first.start) - Date.parse(start) <= WORK_GAP_MS) first.start = start
  return segments
}

class WorkClock {
  closing = false
  private times: string[] = []
  private real: string | null = null
  private closes: { first: string; last: string; name: string; from: number } | null = null
  private noticed = false

  owner(ts: string, command: string | undefined): void {
    const name = closingName(command)
    this.closing = name !== null
    this.noticed = false
    if (name === null) {
      this.closes = null
      if (ts) this.real = ts
    } else if (ts) this.closes = { first: this.closes?.first ?? ts, last: ts, name, from: this.closes?.from ?? this.times.length }
    if (ts) this.times.push(ts)
  }

  notice(): void {
    if (this.closing) this.noticed = true
  }

  work(ts: string): void {
    if (!ts) return
    if (this.closing && this.noticed) this.reopen()
    this.times.push(ts)
    if (!this.closing) this.real = ts
  }

  private reopen(): void {
    if (this.isLate()) this.times.splice(this.closes!.from)
    this.closes = null
    this.closing = false
    this.noticed = false
  }

  private isLate(): boolean {
    const c = this.closes
    return c !== null && this.real !== null && Date.parse(c.first) - Date.parse(this.real) > WORK_GAP_MS
  }

  span(start: string): WorkSpan {
    const c = this.closes
    if (c && this.isLate()) {
      return { lastWork: this.real, segments: withStart(segmentsOf(this.times.slice(0, c.from)), start), closedAt: c.last, closedBy: c.name }
    }
    return { lastWork: this.times.at(-1) ?? null, segments: withStart(segmentsOf(this.times), start) }
  }
}

function claudeResume(loc: Located, lastCwd: string | null, cwds: ReadonlySet<string>): Pick<GraphNode, 'resume' | 'resumeCwd' | 'resumeUnknownDirs'> {
  const r = resumeOf({ id: loc.id, dirs: loc.dirs, lastCwd, cwds }, fishQuote)
  if (r.path !== null) return { resume: r.primary, resumeCwd: r.path }
  return { resume: SESSION_ID_RE.test(loc.id) ? `claude --resume ${loc.id}` : '', resumeCwd: '', resumeUnknownDirs: loc.dirs }
}

async function readClaude(loc: Located, paseo: ReadonlyMap<string, string>): Promise<Session> {
  const tracker = new TurnTracker(new Set())
  const clock = new WorkClock()
  const seq: string[] = []
  const work: boolean[] = []
  const text: string[] = []
  const users: string[] = []
  let lastUserAt: string | null = null
  try {
    for await (const line of streamLines(Bun.file(loc.file).stream())) {
      const rec = parseRecord(line)
      if (!rec) continue
      const said = (rec.type === 'user' || rec.type === 'attachment') && !rec.isSidechain ? classifyUser(rec) : null
      const isWork = tracker.add(rec)
      const ts = rec.timestamp ?? ''
      if (said?.kind === 'text' || (said?.kind === 'command' && !isProbeCommand(said.name))) {
        const command = said.kind === 'command' ? said.name : undefined
        clock.owner(ts, command)
        if (closingName(command) === null) {
          users.push(said.text)
          lastUserAt = ts || null
        }
      } else if (said?.kind === 'notice') clock.notice()
      else if (isWork) clock.work(ts)
      if ((rec.type === 'user' || rec.type === 'assistant') && !rec.isSidechain && ts) {
        seq.push(recordKey(ts, rec.type, contentKey(rec)))
        work.push(isWork && !clock.closing)
        text.push(said?.kind === 'text' || said?.kind === 'command' ? textKey(said.text) : '')
      }
    }
  } catch (e) {
    warn(`cannot read ${loc.file}: ${(e as Error).message}`)
  }
  const s = tracker.summary()
  const node: GraphNode = {
    id: loc.id,
    short: loc.id.slice(0, 8),
    provider: 'claude',
    title: stripTags(bareTitleOf(s.title) ?? ''),
    status: STATUS_NAMES[statusOf(s.title)],
    paseoTitle: paseo.get(loc.id),
    start: s.first,
    file: loc.file,
    ...clock.span(s.first),
    touched: s.touched,
    cwd: s.lastCwd ?? '',
    firstUser: cleanUserText(users[0] ?? ''),
    lastUser: cleanUserText(users.at(-1) ?? ''),
    lastUserAt,
    ...claudeResume(loc, s.lastCwd, s.cwds),
  }
  return { node, seq, work, text, lineTs: [], owners: users.length }
}

function codexTitles(): Map<string, string> {
  const out = new Map<string, string>()
  if (!existsSync(CODEX_INDEX)) return out
  for (const line of readFileSync(CODEX_INDEX, 'utf8').split('\n')) {
    try {
      const j = JSON.parse(line) as { id?: string; thread_name?: string }
      if (j.id && j.thread_name) out.set(j.id, j.thread_name)
    } catch {}
  }
  return out
}

interface CodexRecord {
  timestamp?: string
  type?: string
  payload?: {
    type?: string
    role?: string
    cwd?: string
    timestamp?: unknown
    content?: { type?: unknown; text?: unknown }[]
    forked_from_id?: unknown
    forked_from_ordinal_exclusive?: unknown
    source?: unknown
    thread_source?: unknown
  }
}

type CodexUserKind = 'context' | 'notice' | 'owner'

function codexText(r: CodexRecord): string {
  const content = r.payload?.content
  if (!Array.isArray(content)) return ''
  return content.map((c) => (typeof c?.text === 'string' ? c.text : c?.type === CODEX_IMAGE ? IMAGE_TEXT : '')).join('\n').trim()
}

function codexUserKind(text: string, guardian: boolean): CodexUserKind {
  if (!text || CODEX_CONTEXT_TEXT.some((re) => re.test(text))) return 'context'
  if (guardian || CODEX_NOTICE_TEXT.some((re) => re.test(text)) || isPeerMessage(text) || hasAgentTrailer(text)) return 'notice'
  return 'owner'
}

function codexForkOf(meta: CodexRecord['payload']): Session['forkedFrom'] {
  const parent = meta?.forked_from_id
  if (typeof parent !== 'string' || !parent) return undefined
  const source = meta?.source
  if (typeof source === 'object' && source !== null && 'subagent' in source) return undefined
  const ordinal = meta?.forked_from_ordinal_exclusive
  return { id: parent.toLowerCase(), ordinal: typeof ordinal === 'number' && ordinal > 0 ? ordinal : null }
}

function codexWork(r: CodexRecord): boolean {
  const p = r.payload
  if (r.type !== 'response_item' || !p?.type || CODEX_SERVICE_ITEMS.has(p.type)) return false
  if (p.type !== 'message') return true
  return p.role === 'assistant' && codexText(r) !== NO_RESPONSE
}

function isCodexMessage(r: CodexRecord, role: string): boolean {
  return r.type === 'response_item' && r.payload?.type === 'message' && r.payload.role === role
}

async function readCodex(loc: Located, paseo: ReadonlyMap<string, string>, titles: ReadonlyMap<string, string>): Promise<Session> {
  const clock = new WorkClock()
  let start = ''
  let touched = ''
  let created = ''
  let cwd = ''
  let turn: 'work' | 'probe' = 'work'
  let forkedFrom: Session['forkedFrom']
  let sawMeta = false
  let guardian = false
  let agentProbe = false
  let lastUserAt: string | null = null
  const users: string[] = []
  const lineTs: string[] = []
  try {
    for await (const line of streamLines(Bun.file(loc.file).stream())) {
      let r: CodexRecord
      try {
        r = JSON.parse(line)
      } catch {
        lineTs.push('')
        continue
      }
      const ts = r.timestamp ?? ''
      lineTs.push(ts)
      if (r.type === 'session_meta' && !sawMeta) {
        sawMeta = true
        cwd = r.payload?.cwd ?? ''
        created = (typeof r.payload?.timestamp === 'string' && r.payload.timestamp) || ts
        forkedFrom = codexForkOf(r.payload)
        guardian = r.payload?.thread_source === CODEX_GUARDIAN_SOURCE
      }
      if (ts) touched = ts
      if (isCodexMessage(r, 'user')) {
        const text = codexText(r)
        const kind = codexUserKind(text, guardian)
        if (kind === 'context') continue
        if (kind === 'notice') {
          clock.notice()
          const said = classifyNotice(text)
          if (said.probe !== undefined) {
            if (turn !== 'probe') agentProbe = true
            turn = 'probe'
          } else if (agentProbe && said.agentText) turn = 'work'
          continue
        }
        const command = commandOf(text)
        start ||= ts
        if (command !== undefined && isProbeCommand(command)) {
          turn = 'probe'
          agentProbe = false
          continue
        }
        turn = 'work'
        clock.owner(ts, command)
        if (closingName(command) === null) {
          users.push(text)
          lastUserAt = ts || null
        }
        continue
      }
      if (turn !== 'work' || !codexWork(r)) continue
      if (isCodexMessage(r, 'assistant')) start ||= ts
      clock.work(ts)
    }
  } catch (e) {
    warn(`cannot read ${loc.file}: ${(e as Error).message}`)
  }
  const raw = titles.get(loc.id) ?? null
  const node: GraphNode = {
    id: loc.id,
    short: loc.id.slice(0, 8),
    provider: 'codex',
    title: stripTags(bareTitleOf(raw) ?? ''),
    status: STATUS_NAMES[statusOf(raw)],
    paseoTitle: paseo.get(loc.id),
    start,
    created: created || undefined,
    file: loc.file,
    ...clock.span(start),
    touched,
    cwd,
    firstUser: cleanUserText(users[0] ?? ''),
    lastUser: cleanUserText(users.at(-1) ?? ''),
    lastUserAt,
    resume: SESSION_ID_RE.test(loc.id) ? `codex resume ${loc.id}` : '',
    resumeCwd: cwd,
  }
  return { node, seq: [], work: [], text: [], forkedFrom, lineTs, owners: users.length }
}

async function rgFiles(flags: string[], patterns: string[], roots: string[]): Promise<string[]> {
  const proc = spawnRg(PROG, ['-l', '-F', '--no-messages', '--no-ignore', '--hidden', ...flags], patterns, roots)
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  if (code !== 0 && code !== RG_NO_MATCH) warn(`rg exited ${code}: ${err.slice(0, 300)}`)
  return out.split('\n').filter(Boolean)
}

class Graph {
  private readonly cache = new Map<string, Promise<Session>>()
  private readonly limit = createLimiter(READ_CONCURRENCY)
  private readonly paseo = paseoTitles(PASEO_AGENTS)
  private readonly titles = codexTitles()

  constructor(readonly index: ReadonlyMap<string, Located>) {}

  load(id: string): Promise<Session> {
    let s = this.cache.get(id)
    if (!s) {
      const loc = this.index.get(id)!
      s = this.limit(() => (loc.provider === 'claude' ? readClaude(loc, this.paseo) : readCodex(loc, this.paseo, this.titles)))
      this.cache.set(id, s)
    }
    return s
  }

  async forkCopies(ids: readonly string[]): Promise<string[]> {
    const seeds = await Promise.all(ids.map((id) => this.load(id)))
    const known = new Set(ids)
    const [claude, codex] = await Promise.all([this.claudeCopies(seeds.filter((s) => s.node.provider === 'claude' && s.seq.length > 0)), this.codexCopies(seeds.filter((s) => s.node.provider === 'codex'))])
    return [...new Set([...claude, ...codex])].filter((id) => !known.has(id))
  }

  private async claudeCopies(seeds: readonly Session[]): Promise<string[]> {
    if (seeds.length === 0 || !existsSync(PROJECTS)) return []
    const patterns = [...new Set(seeds.flatMap((s) => s.seq.slice(0, EARLY_KEYS).map((k) => `"timestamp":"${keyTs(k)}"`)))]
    const files = await rgFiles(['--max-depth', String(PROJECT_FILE_DEPTH), '--glob', '*.jsonl'], patterns, [PROJECTS])
    const found = new Set(files.map((f) => basename(f).match(CLAUDE_FILE_RE)?.[1]).filter((x): x is string => x !== undefined && this.index.get(x)?.provider === 'claude'))
    const copies: string[] = []
    for (const other of found) {
      const s = await this.load(other)
      if (seeds.some((seed) => seed !== s && isFork(seed, s, sharedPrefix(seed, s)))) copies.push(other)
    }
    return copies
  }

  private async codexCopies(seeds: readonly Session[]): Promise<string[]> {
    if (seeds.length === 0) return []
    const out = new Set<string>()
    for (const s of seeds) if (s.forkedFrom && this.index.get(s.forkedFrom.id)?.provider === 'codex') out.add(s.forkedFrom.id)
    const roots = CODEX_ROOTS.filter((r) => existsSync(r))
    if (roots.length === 0) return [...out]
    const patterns = seeds.map((s) => `"forked_from_id":"${s.node.id}"`)
    const ids = new Set(seeds.map((s) => s.node.id))
    for (const f of await rgFiles(['--glob', '*.jsonl'], patterns, roots)) {
      const id = basename(f).match(UUID_RE)?.at(-1)
      if (!id || this.index.get(id)?.provider !== 'codex') continue
      const s = await this.load(id)
      if (s.forkedFrom && ids.has(s.forkedFrom.id)) out.add(id)
    }
    return [...out]
  }
}

async function expand(graph: Graph, seeds: readonly string[], handoffs: readonly Handoff[], depth: number): Promise<string[]> {
  const bySession = handoffsBySession(handoffs)
  const seen = new Set(seeds)
  let forks = 0
  let linked = 0
  let level = [...seeds]
  for (let d = 0; level.length > 0; d++) {
    const members = [...level]
    for (let batch = level; batch.length > 0; ) {
      batch = (await graph.forkCopies(batch)).filter((id) => !seen.has(id))
      for (const id of batch) seen.add(id)
      members.push(...batch)
      forks += batch.length
    }
    if (d >= depth) break
    const next: string[] = []
    for (const id of members) {
      for (const h of bySession.get(id) ?? []) {
        for (const ref of [h.createdBy, ...h.consumedBy]) {
          if (seen.has(ref.id)) continue
          seen.add(ref.id)
          if (graph.index.has(ref.id)) next.push(ref.id)
          else warn(`handoff-linked session ${ref.id} has no transcript; skipped`)
        }
      }
    }
    linked += next.length
    level = next
  }
  warn(`--expand (depth ${depth}) added ${forks + linked}: fork copies ${forks}, handoff-linked ${linked}`)
  return [...seen].filter((id) => graph.index.has(id))
}

function graphHandoffs(handoffs: readonly Handoff[], ids: ReadonlySet<string>): GraphHandoff[] {
  const out: GraphHandoff[] = []
  for (const h of handoffs) {
    if (!ids.has(h.createdBy.id) && !h.consumedBy.some((c) => ids.has(c.id))) continue
    out.push({
      file: h.name,
      path: h.path,
      from: h.createdBy.id,
      consumers: h.consumedBy.map((c, i) => ({ session: c.id, at: h.consumedAt[i] ?? null })),
      created: h.createdAt,
      status: h.status,
      heading: truncate(h.heading.replace(/^Init:\s*/, ''), HEADING_CHARS),
    })
  }
  return out.sort((a, b) => a.created.localeCompare(b.created) || a.file.localeCompare(b.file))
}

function checkedThroughOf(key: string, session: Session, value: string): string | null {
  const node = session.node
  const at = Date.parse(value)
  if (node.lastUserAt === null && session.owners > 0) {
    warn(`summary ${key}: the last owner message has no timestamp, so checkedThrough ${value} cannot be checked; marked unverified`)
    return null
  }
  if (node.lastUserAt !== null && at < Date.parse(node.lastUserAt)) {
    warn(`summary ${key}: checkedThrough ${value} is before the last owner message ${node.lastUserAt}; marked unverified`)
    return null
  }
  if (at > Date.parse(node.touched) + MINUTE_MS) {
    warn(`summary ${key}: checkedThrough ${value} is after the last record ${node.touched}; marked unverified`)
    return null
  }
  return value
}

function readSummaries(path: string, sessions: readonly Session[]): Record<string, Summary> {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (e) {
    return fail(PROG, `cannot read summaries ${path}: ${(e as Error).message}`)
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail(PROG, `${path}: expected an object keyed by session id`)
  const out: Record<string, Summary> = {}
  for (const [key, value] of Object.entries(raw)) {
    const k = key.toLowerCase()
    const hits = sessions.filter((s) => s.node.id === k || s.node.id.startsWith(k))
    if (hits.length !== 1) {
      warn(`summary key ${key} ${hits.length === 0 ? 'matches no session in the graph' : 'is ambiguous'}; skipped`)
      continue
    }
    if (typeof value !== 'object' || value === null) return fail(PROG, `${path}: summary for ${key} must be an object`)
    const fields = value as Record<string, unknown>
    const summary: Summary = {}
    for (const f of SUMMARY_FIELDS) {
      const v = fields[f]
      if (v === undefined) continue
      if (typeof v !== 'string') return fail(PROG, `${path}: ${key}.${f} must be a string`)
      summary[f] = v
    }
    const unverified = fields['unverified']
    const checked = fields['checkedThrough']
    if (unverified !== undefined && typeof unverified !== 'boolean') return fail(PROG, `${path}: ${key}.unverified must be a boolean`)
    if (checked !== undefined && (typeof checked !== 'string' || !Number.isFinite(Date.parse(checked)))) return fail(PROG, `${path}: ${key}.checkedThrough must be an ISO timestamp`)
    if (checked !== undefined && unverified === true) return fail(PROG, `${path}: ${key} has both checkedThrough and unverified: true`)
    if (checked === undefined && unverified !== true) warn(`summary ${key}: no checkedThrough; marked unverified`)
    const through = checked === undefined ? null : checkedThroughOf(key, hits[0]!, checked)
    if (through === null) summary.unverified = true
    else summary.checkedThrough = through
    out[hits[0]!.node.id] = summary
  }
  return out
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
}

function renderPage(data: unknown, summaries: Record<string, Summary>): string {
  const tpl = readFileSync(TEMPLATE, 'utf8')
  const found = tpl.match(PLACEHOLDER_RE) ?? []
  if (found.length !== 2 || new Set(found).size !== 2) fail(PROG, `${TEMPLATE} must hold __DATA__ and __SUMMARIES__ once each`)
  const values: Record<string, string> = { __DATA__: scriptJson(data), __SUMMARIES__: scriptJson(summaries) }
  return tpl.replace(PLACEHOLDER_RE, (m) => values[m]!)
}

async function main(): Promise<void> {
  const args = parseCommandLine()
  const index = indexSessions()
  const given = [...new Set(args.ids.map((raw) => resolveId(index, raw).id))]
  const current = args.current ? resolveId(index, args.current).id : undefined
  if (current && !given.includes(current)) given.push(current)
  const graph = new Graph(index)
  const handoffs = readHandoffs(HANDOFF_ROOTS, warn)
  const ids = args.expand ? await expand(graph, given, handoffs, args.depth) : given
  const sessions = await Promise.all(ids.map((id) => graph.load(id)))
  const startOf = (n: GraphNode) => n.start || n.created || ''
  const nodes = sessions.map((s) => s.node).sort((a, b) => startOf(a).localeCompare(startOf(b)) || a.id.localeCompare(b.id))
  const data = {
    generated: new Date().toISOString(),
    title: args.title,
    current: current ?? null,
    nodes,
    forks: forkTree(sessions, warn),
    handoffs: graphHandoffs(handoffs, new Set(ids)),
  }
  const summaries = args.summaries ? readSummaries(args.summaries, sessions) : {}
  const dir = mkdtempSync(join(tmpdir(), 'catch-up-session-graph-'))
  chmodSync(dir, PRIVATE_DIR)
  const html = join(dir, 'session-graph.html')
  const json = join(dir, 'session-graph.json')
  writeFileSync(json, `${JSON.stringify(data, null, 1)}\n`, { flag: 'wx', mode: PRIVATE_FILE })
  writeFileSync(html, renderPage(data, summaries), { flag: 'wx', mode: PRIVATE_FILE })
  process.stdout.write(`${html}\n${json}\n`)
}

await main()
