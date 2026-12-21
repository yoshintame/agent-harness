export interface ContentBlock {
  type?: string
  text?: string
  id?: string
  name?: string
  input?: Record<string, unknown>
  tool_use_id?: string
  content?: unknown
}

export interface TranscriptRecord {
  type: string
  uuid?: string
  timestamp?: string
  cwd?: string
  gitBranch?: string
  isSidechain?: boolean
  isMeta?: boolean
  isCompactSummary?: boolean
  isVisibleInTranscriptOnly?: boolean
  customTitle?: string
  origin?: { kind?: string }
  attachment?: { type?: string; prompt?: unknown; commandMode?: string; origin?: { kind?: string } }
  message?: { model?: string; content?: string | ContentBlock[] }
}

export type Status = '🔴' | '🟡' | '🟢' | 'none'

export type UserKind =
  | { kind: 'text'; text: string }
  | { kind: 'command'; name: string; text: string }
  | { kind: 'interrupt' }
  | { kind: 'notice'; text: string; probe?: string; agentText?: true }
  | { kind: 'ignore' }

export interface TurnSummary {
  title: string | null
  first: string
  touched: string
  lastWork: string
  probe: { name: string; ts: string } | null
  lastUserTs: string
  lastAsstTs: string
  lastAsstText: string
  interruptedAfter: boolean
  lastCwd: string | null
  cwds: Set<string>
  branchSwitches: Map<string, { from: string | null; ts: string }>
}

export const PROBE_COMMANDS: ReadonlySet<string> = new Set([
  'session-status',
  'catch-up',
  'find-session',
  'state-reconstruction',
  'context',
  'cost',
  'usage',
  'status',
  'help',
  'rename',
  'rename-session',
  'btw',
  'compact',
  'model',
  'config',
  'mcp',
  'exit',
])

const NOTICE_PREFIXES = ['<task-notification>', '<paseo-system']
const PEER_PREFIX = 'Another Claude session sent a message:'
const PEER_ORIGIN = 'peer'
const PEER_ENVELOPE_RE = /^<(?:agent|cross-session)-message\b/
const AGENT_NOTICE_RE = /^Agent [0-9a-f-]{36} .*\b(finished|errored)\./
const AGENT_TRAILER_RE = /<paseo-message kind="agent-message"[^<>]*>(?:\s*<\/command-args>)?$/
const AGENT_WRAPPER_RE = /^(?:Another Claude session sent a message:\s*)?<(cross-session-message|paseo-system)\b([^>]*)>/
const PASEO_AGENT_KIND_RE = /\bkind="agent-message"/
const COMMAND_TAG_PREFIX = '<command-'
const COMMAND_TAG_RE = /<command-name>\/?([^<]+)<\/command-name>/
const COMMAND_TEXT_RE = /^[/$]([A-Za-z][\w:-]*)(?=\s|$)/
const ATTACHMENT_BLOCKS: ReadonlySet<string> = new Set(['image', 'document'])
export const IMAGE_TEXT = '[изображение]'
const QUEUED_COMMAND = 'queued_command'
const NOTICE_COMMAND_MODE = 'task-notification'
const PROMPT_COMMAND_MODE = 'prompt'
const NOTICE_ORIGINS: ReadonlySet<string> = new Set(['task-notification', PEER_ORIGIN])
const IGNORED_USER_PREFIXES = [
  '<system-reminder>',
  '<local-command-',
  '<bash-input>',
  '<bash-stdout>',
  '<bash-stderr>',
  'Caveat:',
  '<user-prompt-submit-hook>',
]
const THINKING_BLOCKS: ReadonlySet<string> = new Set(['thinking', 'redacted_thinking'])
const STATUS_MARKS = ['🔴', '🟡', '🟢'] as const
const SYNTHETIC_MODEL = '<synthetic>'
export const NO_RESPONSE = 'No response requested.'
const TITLE_HEAD = '{"type":"custom-title"'
const ATTACHMENT_HEAD = '{"type":"attachment"'

const DEV_PREFIX = 'dev-'

export function isProbeCommand(name: string): boolean {
  return PROBE_COMMANDS.has(name.startsWith(DEV_PREFIX) ? name.slice(DEV_PREFIX.length) : name)
}

export function isPeerMessage(text: string): boolean {
  return text.startsWith(PEER_PREFIX) || PEER_ENVELOPE_RE.test(text)
}

export function hasAgentTrailer(text: string): boolean {
  return AGENT_TRAILER_RE.test(text)
}

export function commandOf(text: string): string | undefined {
  const raw = text.startsWith(COMMAND_TAG_PREFIX) ? (text.match(COMMAND_TAG_RE)?.[1]?.trim() ?? '') : text.match(COMMAND_TEXT_RE)?.[1]
  return raw === undefined ? undefined : commandName(raw)
}

function agentInner(text: string): string | null {
  const m = text.match(AGENT_WRAPPER_RE)
  if (m && (m[1] === 'cross-session-message' || PASEO_AGENT_KIND_RE.test(m[2] ?? ''))) {
    const body = text.slice(m[0].length)
    const end = body.indexOf(`</${m[1]}>`)
    return (end < 0 ? body : body.slice(0, end)).trim()
  }
  return hasAgentTrailer(text) ? text.replace(AGENT_TRAILER_RE, '').trim() : null
}

export type Notice = Extract<UserKind, { kind: 'notice' }>

export function classifyNotice(text: string): Notice {
  const inner = agentInner(text)
  const command = commandOf(inner ?? text)
  if (command !== undefined && isProbeCommand(command)) return { kind: 'notice', text, probe: command }
  return inner !== null && command === undefined ? { kind: 'notice', text, agentText: true } : { kind: 'notice', text }
}

export async function* streamLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buf = ''
  for await (const chunk of stream) {
    buf += decoder.decode(chunk, { stream: true })
    let nl = buf.indexOf('\n')
    while (nl >= 0) {
      yield buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      nl = buf.indexOf('\n')
    }
  }
  buf += decoder.decode()
  if (buf) yield buf
}

export function skipByHead(line: string): boolean {
  return line.startsWith('{"type":"') && !line.startsWith('{"type":"user"') && !line.startsWith('{"type":"assistant"')
}

function isQueuedNotice(a: TranscriptRecord['attachment']): boolean {
  return a?.commandMode === NOTICE_COMMAND_MODE || NOTICE_ORIGINS.has(a?.origin?.kind ?? '')
}

function queuedRecord(rec: TranscriptRecord): TranscriptRecord | null {
  const a = rec.attachment
  if (a?.type !== QUEUED_COMMAND || (typeof a.prompt !== 'string' && !Array.isArray(a.prompt))) return null
  if (!isQueuedNotice(a) && a.commandMode !== PROMPT_COMMAND_MODE) return null
  return { ...rec, message: { content: a.prompt as string | ContentBlock[] } }
}

function commandName(raw: string): string {
  return raw.split(':').pop() ?? raw
}

function hasAttachment(rec: TranscriptRecord): boolean {
  return blocksOf(rec).some((b) => ATTACHMENT_BLOCKS.has(b.type ?? ''))
}

function ownerSaid(rec: TranscriptRecord, text: string): UserKind {
  if (!text) return hasAttachment(rec) ? { kind: 'text', text: IMAGE_TEXT } : { kind: 'ignore' }
  const name = commandOf(text)
  return name === undefined ? { kind: 'text', text } : { kind: 'command', name, text }
}

function classifyQueued(rec: TranscriptRecord, text: string): UserKind {
  if (isQueuedNotice(rec.attachment) || hasAgentTrailer(text)) return classifyNotice(text)
  return ownerSaid(rec, text)
}

export function parseRecord(line: string): TranscriptRecord | null {
  if (!line || (skipByHead(line) && !line.startsWith(TITLE_HEAD) && !line.startsWith(ATTACHMENT_HEAD))) return null
  let rec: unknown
  try {
    rec = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof rec !== 'object' || rec === null) return null
  const type = (rec as { type?: unknown }).type
  if (type === 'attachment') return queuedRecord(rec as TranscriptRecord)
  return type === 'user' || type === 'assistant' || type === 'custom-title' ? (rec as TranscriptRecord) : null
}

export function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((c: ContentBlock) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('\n')
}

export function toolResultText(block: ContentBlock): string {
  const c = block.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((x: ContentBlock) => (typeof x?.text === 'string' ? x.text : '')).join('\n')
  return ''
}

export function blocksOf(rec: TranscriptRecord): ContentBlock[] {
  const content = rec.message?.content
  return Array.isArray(content) ? content.filter((b): b is ContentBlock => typeof b === 'object' && b !== null) : []
}

function isToolResult(rec: TranscriptRecord): boolean {
  return !rec.isMeta && blocksOf(rec).some((c) => c.type === 'tool_result')
}

export function classifyUser(rec: TranscriptRecord): UserKind {
  if (rec.type === 'attachment') return classifyQueued(rec, textOf(rec.message?.content).trim())
  if (rec.isCompactSummary || rec.isVisibleInTranscriptOnly) return { kind: 'ignore' }
  if (blocksOf(rec).some((c) => c.type === 'tool_result')) return { kind: 'ignore' }
  const text = textOf(rec.message?.content).trim()
  if (rec.origin?.kind === PEER_ORIGIN || isPeerMessage(text)) return classifyNotice(text)
  if (rec.isMeta) return { kind: 'ignore' }
  if (text.startsWith('[Request interrupted')) return { kind: 'interrupt' }
  if (NOTICE_PREFIXES.some((p) => text.startsWith(p)) || AGENT_NOTICE_RE.test(text) || hasAgentTrailer(text)) return classifyNotice(text)
  if (IGNORED_USER_PREFIXES.some((p) => text.startsWith(p))) return { kind: 'ignore' }
  return ownerSaid(rec, text)
}

export function statusOf(title: string | null): Status {
  if (!title) return 'none'
  return STATUS_MARKS.find((s) => title.startsWith(s)) ?? 'none'
}

export function bareTitleOf(title: string | null): string | null {
  return title === null ? null : title.replace(/^(🔴|🟡|🟢)\s*/, '')
}

export class TurnTracker {
  private s: TurnSummary = {
    title: null,
    first: '',
    touched: '',
    lastWork: '',
    probe: null,
    lastUserTs: '',
    lastAsstTs: '',
    lastAsstText: '',
    interruptedAfter: false,
    lastCwd: null,
    cwds: new Set(),
    branchSwitches: new Map(),
  }
  private segment: 'work' | 'probe' = 'work'
  private probeName = ''
  private probeByAgent = false
  private prevBranch: string | null = null

  constructor(private readonly branches: ReadonlySet<string>) {}

  add(rec: TranscriptRecord): boolean {
    const s = this.s
    if (rec.type === 'custom-title') {
      if (typeof rec.customTitle === 'string' && rec.customTitle) s.title = rec.customTitle
      return false
    }
    const ts = rec.timestamp ?? ''
    if (ts) {
      if (!s.first || ts < s.first) s.first = ts
      if (ts > s.touched) s.touched = ts
    }
    if (rec.isSidechain) return false
    if (typeof rec.cwd === 'string') {
      s.lastCwd = rec.cwd
      s.cwds.add(rec.cwd)
    }
    if (typeof rec.gitBranch === 'string' && rec.gitBranch !== this.prevBranch) {
      if (this.branches.has(rec.gitBranch) && !s.branchSwitches.has(rec.gitBranch)) {
        s.branchSwitches.set(rec.gitBranch, { from: this.prevBranch, ts })
      }
      this.prevBranch = rec.gitBranch
    }
    const work = rec.type === 'assistant' ? this.addAssistant(rec, ts) : this.addUser(rec, ts)
    if (!ts) return false
    if (this.segment === 'probe') s.probe = { name: this.probeName, ts }
    else if (work) s.lastWork = ts
    return work && this.segment === 'work'
  }

  private addAssistant(rec: TranscriptRecord, ts: string): boolean {
    const s = this.s
    if (this.segment !== 'work' || rec.message?.model === SYNTHETIC_MODEL) return false
    const text = textOf(rec.message?.content).trim()
    if (text === NO_RESPONSE || (!text && blocksOf(rec).every((b) => THINKING_BLOCKS.has(b.type ?? '')))) return false
    if (text) {
      s.lastAsstTs = ts
      s.lastAsstText = text
      s.interruptedAfter = false
    }
    return true
  }

  private addUser(rec: TranscriptRecord, ts: string): boolean {
    const s = this.s
    const u = classifyUser(rec)
    const probe = u.kind === 'command' && isProbeCommand(u.name) ? u.name : u.kind === 'notice' ? u.probe : undefined
    if (probe !== undefined) {
      if (u.kind === 'command' || this.segment !== 'probe') this.probeByAgent = u.kind === 'notice'
      this.segment = 'probe'
      this.probeName = probe
      return false
    }
    if (u.kind === 'notice' && u.agentText && this.probeByAgent) this.segment = 'work'
    if (u.kind === 'text' || u.kind === 'command') {
      this.segment = 'work'
      s.lastUserTs = ts
      s.interruptedAfter = false
      return true
    }
    if (u.kind === 'interrupt' && this.segment === 'work') s.interruptedAfter = true
    return this.segment === 'work' && isToolResult(rec)
  }

  summary(): TurnSummary {
    const s = { ...this.s }
    if (s.probe && s.probe.ts <= s.lastWork) s.probe = null
    if (!s.lastWork) s.lastWork = s.touched
    return s
  }
}

export function summarizeTurns(records: Iterable<TranscriptRecord>, branches: ReadonlySet<string> = new Set()): TurnSummary {
  const tracker = new TurnTracker(branches)
  for (const rec of records) tracker.add(rec)
  return tracker.summary()
}

export function speakerOf(s: Pick<TurnSummary, 'lastUserTs' | 'lastAsstTs' | 'interruptedAfter'>): string {
  if (!s.lastUserTs && !s.lastAsstTs) return '-'
  if (s.lastUserTs > s.lastAsstTs) return 'user (no reply: interrupted mid-turn)'
  return s.interruptedAfter ? 'assistant (then interrupted by user)' : 'assistant (waiting on the user)'
}
