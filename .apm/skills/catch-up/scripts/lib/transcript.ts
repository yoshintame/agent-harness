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
  message?: { model?: string; content?: string | ContentBlock[] }
}

export type Status = '🔴' | '🟡' | '🟢' | 'none'

export type UserKind =
  | { kind: 'text'; text: string }
  | { kind: 'command'; name: string; text: string }
  | { kind: 'interrupt' }
  | { kind: 'notice' }
  | { kind: 'ignore' }

export interface TurnSummary {
  title: string | null
  first: string
  touched: string
  lastWork: string
  probe: { name: string; ts: string } | null
  lastUserTs: string
  lastUserCommand: string | null
  workBeforeLastUser: string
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

const NOTICE_PREFIXES = ['<task-notification>']
const IGNORED_USER_PREFIXES = [
  '<system-reminder>',
  '<local-command-',
  '<bash-input>',
  '<bash-stdout>',
  '<bash-stderr>',
  'Caveat:',
  '<user-prompt-submit-hook>',
]
const STATUS_MARKS = ['🔴', '🟡', '🟢'] as const
const SYNTHETIC_MODEL = '<synthetic>'
export const NO_RESPONSE = 'No response requested.'
const TITLE_HEAD = '{"type":"custom-title"'

const DEV_PREFIX = 'dev-'

export function isProbeCommand(name: string): boolean {
  return PROBE_COMMANDS.has(name.startsWith(DEV_PREFIX) ? name.slice(DEV_PREFIX.length) : name)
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

export function parseRecord(line: string): TranscriptRecord | null {
  if (!line || (skipByHead(line) && !line.startsWith(TITLE_HEAD))) return null
  let rec: unknown
  try {
    rec = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof rec !== 'object' || rec === null) return null
  const type = (rec as { type?: unknown }).type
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
  if (rec.isMeta || rec.isCompactSummary || rec.isVisibleInTranscriptOnly) return { kind: 'ignore' }
  const content = rec.message?.content
  if (blocksOf(rec).some((c) => c.type === 'tool_result')) return { kind: 'ignore' }
  const text = textOf(content).trim()
  if (!text) return { kind: 'ignore' }
  if (text.startsWith('[Request interrupted')) return { kind: 'interrupt' }
  if (text.startsWith('<command-')) {
    const name = text.match(/<command-name>\/?([^<]+)<\/command-name>/)?.[1]?.trim() ?? ''
    return { kind: 'command', name: name.split(':').pop() ?? name, text }
  }
  if (NOTICE_PREFIXES.some((p) => text.startsWith(p))) return { kind: 'notice' }
  if (IGNORED_USER_PREFIXES.some((p) => text.startsWith(p))) return { kind: 'ignore' }
  return { kind: 'text', text }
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
    lastUserCommand: null,
    workBeforeLastUser: '',
    lastAsstTs: '',
    lastAsstText: '',
    interruptedAfter: false,
    lastCwd: null,
    cwds: new Set(),
    branchSwitches: new Map(),
  }
  private segment: 'work' | 'probe' | 'notice' = 'work'
  private probeName = ''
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
    const work = rec.type === 'user' ? this.addUser(rec, ts) : this.addAssistant(rec, ts)
    if (!ts) return false
    if (this.segment === 'probe') s.probe = { name: this.probeName, ts }
    else if (work) s.lastWork = ts
    return work && this.segment === 'work'
  }

  private addAssistant(rec: TranscriptRecord, ts: string): boolean {
    const s = this.s
    if (this.segment !== 'work' || rec.message?.model === SYNTHETIC_MODEL) return false
    const text = textOf(rec.message?.content).trim()
    if (text === NO_RESPONSE) return false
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
    if (u.kind === 'command') this.probeName = u.name
    if (u.kind === 'text' || (u.kind === 'command' && !isProbeCommand(u.name))) {
      this.segment = 'work'
      s.workBeforeLastUser = s.lastWork
      s.lastUserCommand = u.kind === 'command' ? u.name : null
      s.lastUserTs = ts
      s.interruptedAfter = false
      return true
    }
    if (u.kind === 'command') this.segment = 'probe'
    else if (u.kind === 'notice') this.segment = 'notice'
    else if (u.kind === 'interrupt' && this.segment === 'work') s.interruptedAfter = true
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
