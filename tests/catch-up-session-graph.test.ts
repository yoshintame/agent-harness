import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { claudeForks, keyTs, type ForkSession } from '../.apm/skills/catch-up/scripts/lib/forks.ts'
import { parseHandoff } from '../.apm/skills/catch-up/scripts/lib/handoffs.ts'
import { fishQuote } from '../.apm/skills/catch-up/scripts/lib/resume.ts'

const script = resolve(import.meta.dir, '..', '.apm', 'skills', 'catch-up', 'scripts', 'session-graph.ts')

const ORIGIN = 'aaaaaaaa-0000-4000-8000-000000000001'
const FORK = 'aaaaaaab-0000-4000-8000-000000000002'
const FORK2 = 'aaaaaaac-0000-4000-8000-000000000003'
const CLOSER = 'cccccccc-0000-4000-8000-000000000004'
const CODEX = '01a28499-e81a-7f02-8e85-d62564cdf71a'
const CODEX_FORK = '01a28500-0000-7000-8000-000000000001'
const CODEX_SUB = '01a28500-0000-7000-8000-000000000002'
const NEXT = 'dddddddd-0000-4000-8000-000000000005'
const SIDE = 'dddddddd-0000-4000-8000-000000000006'
const UUID_AGENT = 'f0f0f0f0-0000-4000-8000-000000000000'

let home: string
let workDir: string

const slug = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-')
const at = (day: number, minute: number) => `2026-11-${String(day).padStart(2, '0')}T10:${String(minute).padStart(2, '0')}:00.000Z`

function user(id: string, ts: string, content: unknown) {
  return { type: 'user', uuid: `${id}-${ts}-u`, timestamp: ts, sessionId: id, isSidechain: false, cwd: workDir, message: { role: 'user', content } }
}

function assistant(id: string, ts: string, text: string) {
  return { type: 'assistant', uuid: `${id}-${ts}-a`, timestamp: ts, sessionId: id, isSidechain: false, cwd: workDir, message: { role: 'assistant', content: [{ type: 'text', text }] } }
}

function command(id: string, ts: string, name: string) {
  return user(id, ts, `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>`)
}

function writeSession(id: string, records: object[], cwd = workDir) {
  const dir = join(home, '.claude', 'projects', slug(cwd))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.jsonl`), records.map((r) => JSON.stringify(r)).join('\n') + '\n')
}

function sharedHistory(id: string) {
  return [
    user(id, at(1, 0), 'design the widget model'),
    assistant(id, at(1, 1), 'draft one'),
    user(id, at(1, 2), 'tighten it </script><script>alert(1)</script> __SUMMARIES__'),
    assistant(id, at(1, 3), 'draft two'),
    user(id, at(1, 4), 'good'),
    assistant(id, at(1, 5), 'saved'),
  ]
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'catch-up-session-graph-')))
  workDir = join(home, 'work', 'proj')
  mkdirSync(workDir, { recursive: true })

  writeSession(ORIGIN, [
    ...sharedHistory(ORIGIN),
    ...[6, 7, 8, 9, 10, 11].map((m) => (m % 2 ? assistant(ORIGIN, at(1, m), `step ${m}`) : user(ORIGIN, at(1, m), `next ${m}`))),
    { type: 'custom-title', customTitle: '🟢 groom/widget-model', sessionId: ORIGIN },
  ])
  writeSession(FORK, [
    ...sharedHistory(FORK),
    user(FORK, at(2, 0), 'side question'),
    { type: 'custom-title', customTitle: '🔴 groom/widget-model (fork)', sessionId: FORK },
  ])
  writeSession(FORK2, [
    ...sharedHistory(FORK2),
    user(FORK2, at(2, 0), 'side question'),
    assistant(FORK2, at(3, 0), 'side answer'),
    user(FORK2, at(3, 1), 'and more'),
    { type: 'custom-title', customTitle: '🔴 groom/widget-model (fork) (fork)', sessionId: FORK2 },
  ])
  writeSession(CLOSER, [
    command(CLOSER, at(4, 0), 'handoff-pickup'),
    assistant(CLOSER, at(4, 1), 'built it'),
    command(CLOSER, at(5, 0), 'dev-session-status'),
    assistant(CLOSER, at(5, 1), 'status report'),
    command(CLOSER, at(9, 0), 'done'),
    assistant(CLOSER, at(9, 1), 'closed'),
    { type: 'custom-title', customTitle: '🟢 impl/widget', sessionId: CLOSER },
  ])

  const handoffDir = join(home, '.agents', 'handoffs', slug(workDir))
  mkdirSync(handoffDir, { recursive: true })
  writeFileSync(
    join(handoffDir, 'widget-build.md'),
    `---\nstatus: consumed\ncreated_by: claude:${ORIGIN}\ncreated_at: ${at(1, 8)}\nconsumed_by: [claude:${CLOSER}]\nconsumed_at: [${at(4, 0)}]\n---\n\n# Init: build the widget\n`,
  )

  writeRollout(CODEX, at(6, 0), [
    codexMessage(at(6, 1), 'user', '# AGENTS.md instructions for x'),
    codexMessage(at(6, 2), 'user', 'port the widget'),
    codexMessage(at(6, 3), 'assistant', 'ported'),
    codexMessage(at(6, 4), 'user', '<skill>\n<name>extract</name>\nskill body'),
    codexMessage(at(6, 5), 'user', `Agent ${UUID_AGENT} (worker) finished.`),
    codexMessage(at(6, 6), 'assistant', 'No response requested.'),
    codexMessage(at(6, 7), 'developer', 'settings changed'),
    codexMessage(at(7, 0), 'user', '$session-status'),
    codexMessage(at(7, 1), 'assistant', 'status'),
    { timestamp: at(8, 0), type: 'event_msg', payload: { type: 'thread_settings_applied' } },
  ])
  writeFileSync(join(home, '.codex', 'session_index.jsonl'), JSON.stringify({ id: CODEX, thread_name: '🟡 port/widget' }) + '\n')

  writeAgent('proj', 'old.json', { id: 'agent-0', title: 'Old title', updatedAt: '2026-11-01T00:00:00.000Z', sessionId: null, providerSessionId: null, persistence: { provider: 'claude', sessionId: ORIGIN, nativeHandle: ORIGIN }, runtimeInfo: { sessionId: ORIGIN } })
  writeAgent('proj', 'agent.json', {
    id: 'agent-1',
    title: 'Widget model',
    updatedAt: '2026-11-02T00:00:00.000Z',
    sessionId: null,
    providerSessionId: null,
    persistence: { provider: 'claude', sessionId: ORIGIN, nativeHandle: ORIGIN, metadata: { provider: 'claude', cwd: workDir } },
    runtimeInfo: { sessionId: ORIGIN },
  })
  writeAgent('proj', 'codex.json', { id: 'agent-2', title: 'Port agent', updatedAt: '2026-11-06T00:00:00.000Z', sessionId: null, providerSessionId: null, persistence: null, runtimeInfo: { sessionId: CODEX } })
})

function writeAgent(dir: string, file: string, agent: object) {
  mkdirSync(join(home, '.paseo', 'agents', dir), { recursive: true })
  writeFileSync(join(home, '.paseo', 'agents', dir, file), JSON.stringify(agent))
}

function codexMessage(ts: string, role: string, text: string) {
  return { timestamp: ts, type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } }
}

function writeRollout(id: string, start: string, records: object[], meta: object = {}) {
  const dir = join(home, '.codex', 'sessions', '2026', '11', '06')
  mkdirSync(dir, { recursive: true })
  const lines = [{ timestamp: start, type: 'session_meta', payload: { id, cwd: workDir, source: 'vscode', ...meta } }, ...records]
  writeFileSync(join(dir, `rollout-2026-11-06T10-00-00-${id}.jsonl`), lines.map((r) => JSON.stringify(r)).join('\n') + '\n')
}

function writeHandoff(name: string, from: string, consumers: string[], times: string[], created: string) {
  const dir = join(home, '.agents', 'handoffs', slug(workDir))
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, name),
    `---\nstatus: consumed\ncreated_by: claude:${from}\ncreated_at: ${created}\nconsumed_by: [${consumers.map((c) => `claude:${c}`).join(', ')}]\nconsumed_at: [${times.join(', ')}]\n---\n\n# Init: ${name}\n`,
  )
}

afterEach(() => {
  rmSync(home, { force: true, recursive: true })
})

function testEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, TMPDIR: home, ...extra }
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PASEO_HOME']) if (!(key in extra)) delete env[key]
  return env
}

function run(args: string[], extra: Record<string, string> = {}, cwd?: string) {
  const proc = Bun.spawnSync(['bun', script, ...args], { env: testEnv(extra), stdout: 'pipe', stderr: 'pipe', cwd })
  const out = proc.stdout.toString()
  if (proc.exitCode !== 0) return { code: proc.exitCode, stderr: proc.stderr.toString(), data: null, html: '' }
  const [html, json] = out.trimEnd().split('\n')
  expect(html).toMatch(new RegExp(`^${home}/catch-up-session-graph-[^/]+/session-graph\\.html$`))
  expect(json).toBe(html!.replace(/\.html$/, '.json'))
  return { code: 0, stderr: proc.stderr.toString(), data: JSON.parse(readFileSync(json!, 'utf8')), html: readFileSync(html!, 'utf8') }
}

const nodeOf = (data: { nodes: { id: string }[] }, id: string) => data.nodes.find((n) => n.id === id) as Record<string, unknown>

interface FakeElement {
  innerHTML: string
  textContent: string
  checked: boolean
  style: Record<string, string>
  dataset: Record<string, string>
  setAttribute(): void
  addEventListener(): void
  querySelector(): FakeElement
  querySelectorAll(): FakeElement[]
}

function renderPage(html: string, hash = '') {
  const script = html.match(/<script>([\s\S]*)<\/script>/)![1]!
  const elements = new Map<string, FakeElement>()
  const element = (id: string): FakeElement => {
    let el = elements.get(id)
    if (!el) {
      el = { innerHTML: '', textContent: '', checked: true, style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, querySelector: () => element(`${id}>`), querySelectorAll: () => [] }
      elements.set(id, el)
    }
    return el
  }
  const document = { getElementById: element, querySelectorAll: () => [], documentElement: {}, title: '' }
  const style = () => ({ getPropertyValue: () => '' })
  new Function('document', 'getComputedStyle', 'location', 'innerWidth', 'addEventListener', script)(document, style, { hash: `#${hash}` }, 1500, () => {})
  const svg = element('chart').innerHTML
  return {
    svg,
    rows: [...svg.matchAll(/<g class="row[^"]*" data-id="([^"]+)"/g)].map((m) => m[1]),
    groups: (svg.match(/fill="var\(--surface-2\)" rx="6"/g) ?? []).length,
    heading: element('heading').textContent,
    card: element('card').innerHTML,
    table: element('table').innerHTML,
  }
}

test('expands a prefix into its fork copies and handoff-linked sessions and builds the fork tree from the main line', () => {
  const r = run(['aaaaaaaa', '--expand'])

  expect(r.code, r.stderr).toBe(0)
  expect(r.data.nodes.map((n: { id: string }) => n.id).sort()).toEqual([ORIGIN, FORK, FORK2, CLOSER].sort())
  expect(r.data.forks).toEqual([
    { parent: ORIGIN, child: FORK2, at: at(1, 5), shared: 6 },
    { parent: FORK2, child: FORK, at: at(2, 0), shared: 7 },
  ])
  expect(r.data.handoffs).toEqual([
    {
      file: 'widget-build.md',
      path: join(home, '.agents', 'handoffs', slug(workDir), 'widget-build.md'),
      from: ORIGIN,
      consumers: [{ session: CLOSER, at: at(4, 0) }],
      created: at(1, 8),
      status: 'consumed',
      heading: 'build the widget',
    },
  ])
  expect(nodeOf(r.data, ORIGIN)).toMatchObject({ title: 'groom/widget-model', status: 'done', paseoTitle: 'Widget model', resume: `cd ${workDir} && claude --resume ${ORIGIN}`, resumeCwd: workDir })
})

test('draws a late /done after a probe-only gap as a separate close, not as work', () => {
  const r = run([CLOSER])

  expect(r.data.nodes).toHaveLength(1)
  expect(nodeOf(r.data, CLOSER)).toMatchObject({ start: at(4, 0), lastWork: at(4, 1), closedAt: at(9, 0), closedBy: 'done', touched: at(9, 1), file: join(home, '.claude', 'projects', slug(workDir), `${CLOSER}.jsonl`) })
})

test('reads a Codex rollout: skill bodies, notifications, empty replies and trailing probes do not extend the work', () => {
  const r = run([CODEX.slice(0, 13)])

  expect(nodeOf(r.data, CODEX)).toMatchObject({
    provider: 'codex',
    title: 'port/widget',
    status: 'paused',
    start: at(6, 2),
    created: at(6, 0),
    lastWork: at(6, 3),
    touched: at(8, 0),
    cwd: workDir,
    firstUser: 'port the widget',
    lastUser: 'port the widget',
    paseoTitle: 'Port agent',
    resume: `codex resume ${CODEX}`,
    file: join(home, '.codex', 'sessions', '2026', '11', '06', `rollout-2026-11-06T10-00-00-${CODEX}.jsonl`),
  })
})

test('injects data and summaries into the page without letting transcript text close the script', () => {
  const summaries = join(home, 'summaries.json')
  writeFileSync(summaries, JSON.stringify({ [ORIGIN.slice(0, 8)]: { start: 'began </script>', done: 'built', end: 'closed', checkedThrough: at(1, 10) } }))

  const r = run([ORIGIN, '--summaries', summaries, '--current', CLOSER, '--title', 'Widget'])

  expect(r.code, r.stderr).toBe(0)
  expect(r.data.current).toBe(CLOSER)
  expect(r.data.title).toBe('Widget')
  expect(r.html).not.toContain('__DATA__')
  expect(r.html).not.toContain('<script>alert(1)')
  expect(r.html.match(/<\/script>/g)).toHaveLength(1)
  expect(r.html).toContain(`const SUM = {"${ORIGIN}":{"start":"began \\u003c/script>","done":"built","end":"closed","checkedThrough":"${at(1, 10)}"}};`)
})

test('rejects an ambiguous prefix and an unknown id', () => {
  const ambiguous = run(['aaaaaaa'])
  const unknown = run(['ffffffff'])

  expect(ambiguous.code).toBe(1)
  expect(ambiguous.stderr).toContain('aaaaaaa is ambiguous')
  expect(unknown.code).toBe(1)
  expect(unknown.stderr).toContain('no Claude or Codex session matches ffffffff')
})

test('aligns consumed_at with consumers and skips entries without a session id', () => {
  const h = parseHandoff(
    '/x/h.md',
    'h.md',
    `---\ncreated_by: ${ORIGIN}\ncreated_at: ${at(1, 0)}\nconsumed_by: [unknown, codex:${CODEX}]\nconsumed_at: [${at(2, 0)}, ${at(3, 0)}]\n---\n# Title\n`,
  )

  expect(h).toMatchObject({ consumedBy: [{ kind: 'codex', id: CODEX }], consumedAt: [at(3, 0)], heading: 'Title' })
})

test('splits a fork family by the ordered shared prefix even when later records match by coincidence', () => {
  const A = 'dddddddd-0000-4000-8000-00000000000a'
  const B = 'dddddddd-0000-4000-8000-00000000000b'
  const C = 'dddddddd-0000-4000-8000-00000000000c'
  const common = (id: string) => [user(id, at(10, 0), 'start'), assistant(id, at(10, 1), 'ok'), user(id, at(10, 2), 'go on')]
  writeSession(A, [...common(A), assistant(A, at(10, 3), 'a3'), user(A, at(10, 4), 'a4'), assistant(A, at(10, 5), 'a5')])
  writeSession(B, [...common(B), assistant(B, at(10, 13), 'b3'), user(B, at(10, 14), 'b4')])
  writeSession(C, [...common(C), assistant(C, at(10, 3), 'a3'), user(C, at(10, 14), 'b4')])

  const r = run([A, B, C])

  expect(r.code, r.stderr).toBe(0)
  expect(r.data.forks).toEqual([
    { parent: A, child: B, at: at(10, 2), shared: 3 },
    { parent: A, child: C, at: at(10, 3), shared: 4 },
  ])
})

test('finds a fork made right after the first answer and keeps as main line the copy with real work after the split', () => {
  const P = 'eeeeeeee-0000-4000-8000-000000000001'
  const Q = 'efeeeeee-0000-4000-8000-000000000002'
  const head = (id: string) => [user(id, at(11, 0), 'start'), assistant(id, at(11, 1), 'ok')]
  writeSession(P, [...head(P), command(P, at(11, 2), 'session-status'), assistant(P, at(11, 3), 'status report'), assistant(P, at(11, 4), 'more report')])
  writeSession(Q, [...head(Q), user(Q, at(11, 5), 'real follow-up')])

  const r = run([P, '--expand'])

  expect(r.code, r.stderr).toBe(0)
  expect(r.data.nodes.map((n: { id: string }) => n.id).sort()).toEqual([P, Q])
  expect(r.data.forks).toEqual([{ parent: Q, child: P, at: at(11, 1), shared: 2 }])
})

test('takes Codex forks from forked_from_id, dates the split by the parent ordinal and skips subagent threads', () => {
  writeRollout(CODEX_FORK, at(6, 10), [codexMessage(at(6, 11), 'user', 'try another port'), codexMessage(at(6, 12), 'assistant', 'tried')], {
    forked_from_id: CODEX,
    forked_from_ordinal_exclusive: 4,
  })
  writeRollout(CODEX_SUB, at(6, 20), [codexMessage(at(6, 21), 'assistant', 'sub work')], {
    forked_from_id: CODEX,
    source: { subagent: { thread_spawn: { parent_thread_id: CODEX } } },
  })

  const fromChild = run([CODEX_FORK, '--expand'])
  const fromParent = run([CODEX, '--expand'])

  for (const r of [fromChild, fromParent]) {
    expect(r.code, r.stderr).toBe(0)
    expect(r.data.nodes.map((n: { id: string }) => n.id).sort()).toEqual([CODEX, CODEX_FORK].sort())
    expect(r.data.forks).toEqual([{ parent: CODEX, child: CODEX_FORK, at: at(6, 3), shared: 4 }])
  }
})

test('--expand walks handoffs from every added session, fork copies included, up to --depth hops', () => {
  writeSession(NEXT, [user(NEXT, at(12, 0), 'next step'), assistant(NEXT, at(12, 1), 'done next')])
  writeSession(SIDE, [user(SIDE, at(13, 0), 'side step'), assistant(SIDE, at(13, 1), 'done side')])
  writeHandoff('to-next.md', CLOSER, [NEXT], [at(12, 0)], at(9, 2))
  writeHandoff('to-side.md', FORK, [SIDE], [at(13, 0)], at(2, 1))

  const one = run([ORIGIN, '--expand'])
  const two = run([ORIGIN, '--expand', '--depth', '2'])

  expect(one.code, one.stderr).toBe(0)
  expect(one.data.nodes.map((n: { id: string }) => n.id).sort()).toEqual([ORIGIN, FORK, FORK2, CLOSER, SIDE].sort())
  expect(one.stderr).toContain('--expand (depth 1) added 4: fork copies 2, handoff-linked 2')
  expect(two.data.nodes.map((n: { id: string }) => n.id).sort()).toEqual([ORIGIN, FORK, FORK2, CLOSER, SIDE, NEXT].sort())
  expect(two.stderr).toContain('--expand (depth 2) added 5: fork copies 2, handoff-linked 3')
})

test('leaves every consumer time unknown when consumed_at does not line up with consumed_by', () => {
  writeSession(NEXT, [user(NEXT, at(12, 0), 'next step'), assistant(NEXT, at(12, 1), 'done next')])
  writeHandoff('two.md', ORIGIN, [CLOSER, NEXT], [at(12, 0)], at(1, 9))
  writeHandoff('paired.md', ORIGIN, [CLOSER, NEXT], [at(4, 0), at(12, 0)], at(1, 9))

  const r = run([ORIGIN, CLOSER, NEXT])
  const consumers = (file: string) => r.data.handoffs.find((h: { file: string }) => h.file === file).consumers

  expect(consumers('two.md')).toEqual([
    { session: CLOSER, at: null },
    { session: NEXT, at: null },
  ])
  expect(consumers('paired.md')).toEqual([
    { session: CLOSER, at: at(4, 0) },
    { session: NEXT, at: at(12, 0) },
  ])
})

test('keeps checkedThrough only when it reaches the last owner message and marks every other summary unverified', () => {
  const summaries = join(home, 'summaries.json')
  writeSession(NEXT, [user(NEXT, at(12, 0), 'next step'), assistant(NEXT, at(12, 1), 'done next')])
  writeFileSync(
    summaries,
    JSON.stringify({
      [CLOSER]: { done: 'built', unverified: true },
      [ORIGIN]: { done: 'designed', checkedThrough: at(1, 10) },
      [FORK2]: { done: 'side', checkedThrough: at(2, 0) },
      [NEXT]: { done: 'next' },
    }),
  )

  const r = run([ORIGIN, CLOSER, FORK2, NEXT, '--summaries', summaries])
  const page = renderPage(r.html, `card=${ORIGIN.slice(0, 8)}`)

  expect(r.code, r.stderr).toBe(0)
  expect(nodeOf(r.data, ORIGIN).lastUserAt).toBe(at(1, 10))
  expect(nodeOf(r.data, FORK2).lastUserAt).toBe(at(3, 1))
  expect(r.html).toContain(
    `const SUM = {"${CLOSER}":{"done":"built","unverified":true},"${ORIGIN}":{"done":"designed","checkedThrough":"${at(1, 10)}"},"${FORK2}":{"done":"side","unverified":true},"${NEXT}":{"done":"next","unverified":true}};`,
  )
  expect(r.stderr).toContain(`checkedThrough ${at(2, 0)} is before the last owner message ${at(3, 1)}`)
  expect(page.card).toContain('сверено по репликам до 2026-11-01 10:10')
  expect(renderPage(r.html, `card=${NEXT.slice(0, 8)}`).card).toContain('по пересказу субагента, не сверено')
})

test('rejects a checkedThrough that is not a timestamp or that comes with unverified', () => {
  const bad = join(home, 'bad.json')
  const both = join(home, 'both.json')
  writeFileSync(bad, JSON.stringify({ [ORIGIN]: { done: 'x', checkedThrough: 'yesterday' } }))
  writeFileSync(both, JSON.stringify({ [ORIGIN]: { done: 'x', checkedThrough: at(1, 10), unverified: true } }))

  const r1 = run([ORIGIN, '--summaries', bad])
  const r2 = run([ORIGIN, '--summaries', both])

  expect(r1.code).toBe(1)
  expect(r1.stderr).toContain(`${ORIGIN}.checkedThrough must be an ISO timestamp`)
  expect(r2.code).toBe(1)
  expect(r2.stderr).toContain(`${ORIGIN} has both checkedThrough and unverified: true`)
})

test('writes the page and data into a private directory', () => {
  const r = run([CLOSER])
  const out = Bun.spawnSync(['bun', script, CLOSER], { env: testEnv(), stdout: 'pipe' }).stdout.toString()
  const [html, json] = out.trimEnd().split('\n')

  expect(r.code).toBe(0)
  expect(statSync(join(html!, '..')).mode & 0o777).toBe(0o700)
  expect(statSync(html!).mode & 0o777).toBe(0o600)
  expect(statSync(json!).mode & 0o777).toBe(0o600)
})

test('a title-only transcript gives empty dates instead of failing', () => {
  const EMPTY = 'abababab-0000-4000-8000-000000000009'
  writeSession(EMPTY, [{ type: 'custom-title', customTitle: '🔴 empty', sessionId: EMPTY }])

  const r = run([EMPTY])

  expect(r.code, r.stderr).toBe(0)
  expect(nodeOf(r.data, EMPTY)).toMatchObject({ title: 'empty', start: '', lastWork: null })
})

test('quotes the resume directory for fish and keeps the raw path apart', () => {
  const odd = join(home, 'work', "it's a\\dir")
  mkdirSync(odd, { recursive: true })
  const ODD = 'acacacac-0000-4000-8000-000000000010'
  const rec = (r: Record<string, unknown>) => ({ ...r, cwd: odd })
  writeSession(ODD, [rec(user(ODD, at(14, 0), 'hi')), rec(assistant(ODD, at(14, 1), 'hello'))], odd)

  const r = run([ODD])

  expect(fishQuote("/a/it's a\\dir")).toBe("'/a/it\\'s a\\\\dir'")
  expect(fishQuote('/plain/path')).toBe('/plain/path')
  expect(nodeOf(r.data, ODD)).toMatchObject({ resume: `cd ${fishQuote(odd)} && claude --resume ${ODD}`, resumeCwd: odd })
})

test('records present in only one copy before the split, like a parallel tool result, do not move the divergence', () => {
  const O = 'babababa-0000-4000-8000-000000000011'
  const K = 'bcbcbcbc-0000-4000-8000-000000000012'
  const shared = (id: string) => [user(id, at(15, 0), 'start'), assistant(id, at(15, 1), 'reading')]
  const extra = (id: string, ts: string) => user(id, ts, [{ type: 'tool_result', tool_use_id: ts, content: 'written to one copy only' }])
  writeSession(O, [...shared(O), extra(O, at(15, 2)), assistant(O, at(15, 3), 'read'), user(O, at(15, 4), 'continue'), assistant(O, at(15, 5), 'continued'), assistant(O, at(15, 6), 'more'), user(O, at(15, 7), 'next')])
  writeSession(K, [...shared(K), assistant(K, at(15, 3), 'read'), user(K, at(15, 4), 'continue'), extra(K, '2026-11-15T10:04:30.000Z'), assistant(K, at(15, 5), 'continued'), user(K, at(15, 20), 'side')])

  const r = run([O, K])

  expect(r.code, r.stderr).toBe(0)
  expect(r.data.forks).toEqual([{ parent: O, child: K, at: at(15, 5), shared: 5 }])
})

test('a Codex notification starts a service turn: its reasoning and empty reply are not work, a skill body keeps the owner turn', () => {
  const NOTIFIED = '01a28600-0000-7000-8000-000000000001'
  const SKILLED = '01a28600-0000-7000-8000-000000000002'
  writeRollout(NOTIFIED, at(16, 0), [
    codexMessage(at(16, 1), 'user', 'do the port'),
    codexMessage(at(16, 2), 'assistant', 'ported'),
    codexMessage(at(16, 3), 'user', `Agent ${UUID_AGENT} (worker) finished.\n\n<agent-response>done</agent-response>`),
    { timestamp: at(16, 4), type: 'response_item', payload: { type: 'reasoning', summary: [] } },
    codexMessage(at(16, 5), 'assistant', 'No response requested.'),
    codexMessage(at(16, 6), 'user', '<turn_aborted>\nThe user interrupted'),
    { timestamp: at(16, 7), type: 'response_item', payload: { type: 'function_call', name: 'shell' } },
  ])
  writeRollout(SKILLED, at(16, 0), [
    codexMessage(at(16, 1), 'user', '<recommended_plugins>\nplugins'),
    codexMessage(at(16, 2), 'user', '$extract the notes'),
    codexMessage(at(16, 3), 'user', '<skill>\n<name>extract</name>\nskill body'),
    { timestamp: at(16, 4), type: 'response_item', payload: { type: 'reasoning', summary: [] } },
    codexMessage(at(16, 5), 'assistant', 'extracted'),
  ])

  const r = run([NOTIFIED, SKILLED])

  expect(r.code, r.stderr).toBe(0)
  expect(nodeOf(r.data, NOTIFIED)).toMatchObject({ start: at(16, 1), lastWork: at(16, 2), lastUserAt: at(16, 1), touched: at(16, 7) })
  expect(nodeOf(r.data, SKILLED)).toMatchObject({ start: at(16, 2), lastWork: at(16, 5), firstUser: '$extract the notes' })
})

test('a session of probes only has no work: no bar, a marker at its start, and it neither widens the page nor wins the main line', () => {
  const PROBE = 'abababab-0000-4000-8000-000000000020'
  const CODEX_PROBE = '01a28600-0000-7000-8000-000000000003'
  writeSession(PROBE, [command(PROBE, '2026-12-20T10:00:00.000Z', 'session-status'), assistant(PROBE, '2026-12-20T10:01:00.000Z', 'status report')])
  writeRollout(CODEX_PROBE, at(17, 0), [codexMessage(at(17, 1), 'user', '$session-status'), codexMessage(at(17, 2), 'assistant', 'status')])
  const P = 'abababab-0000-4000-8000-000000000021'
  const Q = 'abababab-0000-4000-8000-000000000022'
  const head = (id: string) => [user(id, at(18, 0), 'start'), assistant(id, at(18, 1), 'ok')]
  writeSession(P, [...head(P), command(P, at(18, 2), 'session-status'), assistant(P, at(18, 3), 'report'), assistant(P, at(18, 4), 'more report'), assistant(P, at(18, 5), 'even more')])
  writeSession(Q, [...head(Q), user(Q, at(18, 6), 'real follow-up')])

  const r = run([ORIGIN, PROBE, CODEX_PROBE, P, Q])
  const page = renderPage(r.html, 'all')

  expect(r.code, r.stderr).toBe(0)
  expect(nodeOf(r.data, PROBE)).toMatchObject({ start: '2026-12-20T10:00:00.000Z', lastWork: null, lastUser: '', lastUserAt: '' })
  expect(nodeOf(r.data, CODEX_PROBE)).toMatchObject({ start: at(17, 1), lastWork: null })
  expect(r.data.forks).toEqual([{ parent: Q, child: P, at: at(18, 1), shared: 2 }])
  expect(page.heading).toEndWith('ноябрь 2026')
  expect(page.rows).toContain(PROBE)
  expect(page.svg).toContain('без работы')
  expect(page.svg.match(/без работы/g)).toHaveLength(2)
})

test('trailing closing commands make one late close: Monday work, Friday $paused, Saturday $done', () => {
  const LATE = '01a28600-0000-7000-8000-000000000004'
  const CLAUDE_LATE = 'abababab-0000-4000-8000-000000000023'
  const SOON = 'abababab-0000-4000-8000-000000000024'
  writeRollout(LATE, at(16, 0), [
    codexMessage(at(16, 1), 'user', 'build it'),
    codexMessage(at(16, 2), 'assistant', 'built'),
    codexMessage(at(20, 0), 'user', '$paused'),
    codexMessage(at(20, 1), 'assistant', 'paused note written'),
    codexMessage(at(20, 2), 'user', '$session-status'),
    codexMessage(at(20, 3), 'assistant', 'status'),
    codexMessage(at(21, 0), 'user', '$dev-done'),
    codexMessage(at(21, 1), 'assistant', 'closed'),
  ])
  writeSession(CLAUDE_LATE, [
    user(CLAUDE_LATE, at(16, 0), 'build it'),
    assistant(CLAUDE_LATE, at(16, 1), 'built'),
    command(CLAUDE_LATE, at(20, 0), 'dev-paused'),
    assistant(CLAUDE_LATE, at(20, 1), 'paused note written'),
    command(CLAUDE_LATE, at(21, 0), 'done'),
    assistant(CLAUDE_LATE, at(21, 1), 'closed'),
  ])
  writeSession(SOON, [user(SOON, at(16, 0), 'build it'), assistant(SOON, at(16, 1), 'built'), command(SOON, at(17, 0), 'done'), assistant(SOON, at(17, 1), 'closed')])

  const r = run([LATE, CLAUDE_LATE, SOON])

  expect(r.code, r.stderr).toBe(0)
  expect(nodeOf(r.data, LATE)).toMatchObject({ lastWork: at(16, 2), closedAt: at(21, 0), closedBy: 'done', lastUserAt: at(16, 1), lastUser: 'build it' })
  expect(nodeOf(r.data, CLAUDE_LATE)).toMatchObject({ lastWork: at(16, 1), closedAt: at(21, 0), closedBy: 'done' })
  expect(nodeOf(r.data, SOON)).toMatchObject({ lastWork: at(17, 1) })
  expect(nodeOf(r.data, SOON).closedAt).toBeUndefined()
})

test('a copy whose only turns after the split are a late /done does not become the main line', () => {
  const P = 'abababab-0000-4000-8000-000000000025'
  const Q = 'abababab-0000-4000-8000-000000000026'
  const head = (id: string) => [user(id, at(16, 0), 'start'), assistant(id, at(16, 1), 'ok'), user(id, at(16, 2), 'go'), assistant(id, at(16, 3), 'went')]
  writeSession(P, [...head(P), command(P, at(20, 0), 'done'), assistant(P, at(20, 1), 'closing'), assistant(P, at(20, 2), 'closing more'), assistant(P, at(20, 3), 'closed')])
  writeSession(Q, [...head(Q), user(Q, at(16, 5), 'real follow-up')])

  const r = run([P, Q])

  expect(r.code, r.stderr).toBe(0)
  expect(r.data.forks).toEqual([{ parent: Q, child: P, at: at(16, 3), shared: 4 }])
  expect(nodeOf(r.data, P)).toMatchObject({ lastWork: at(16, 3), closedAt: at(20, 0) })
})

test('a fork made right after the first owner message is found from either id and through --expand across project folders', () => {
  const P = 'abababab-0000-4000-8000-000000000027'
  const Q = 'abababab-0000-4000-8000-000000000028'
  const R = 'abababab-0000-4000-8000-000000000029'
  const otherDir = join(home, 'work', 'other')
  mkdirSync(otherDir, { recursive: true })
  writeSession(P, [user(P, at(19, 0), 'start the thing'), assistant(P, at(19, 1), 'started'), user(P, at(19, 2), 'continue')])
  writeSession(Q, [user(Q, at(19, 0), 'start the thing'), assistant(Q, at(19, 5), 'other path')], otherDir)
  writeSession(R, [user(R, at(19, 0), 'a different first message'), assistant(R, at(19, 6), 'unrelated')])
  const subagents = join(home, '.claude', 'projects', slug(workDir), P, 'subagents')
  mkdirSync(subagents, { recursive: true })
  writeFileSync(join(subagents, 'abababab-0000-4000-8000-000000000030.jsonl'), JSON.stringify(user(P, at(19, 0), 'start the thing')) + '\n')

  const explicit = run([P, Q, R])
  const expanded = run([P, '--expand'])

  expect(explicit.code, explicit.stderr).toBe(0)
  expect(explicit.data.forks).toEqual([{ parent: P, child: Q, at: at(19, 0), shared: 1 }])
  expect(expanded.code, expanded.stderr).toBe(0)
  expect(expanded.data.nodes.map((n: { id: string }) => n.id).sort()).toEqual([P, Q])
  expect(expanded.data.forks).toEqual([{ parent: P, child: Q, at: at(19, 0), shared: 1 }])
})

test('an ambiguous fork family is drawn from confirmed pairs only', () => {
  const A = 'd1d1d1d1-0000-4000-8000-00000000000a'
  const B = 'd1d1d1d1-0000-4000-8000-00000000000b'
  const C = 'd1d1d1d1-0000-4000-8000-00000000000c'
  const rec: Record<string, (id: string) => object> = {
    a: (id) => assistant(id, at(17, 0), 'a'),
    b: (id) => user(id, at(17, 1), 'b'),
    c: (id) => assistant(id, at(17, 2), 'c'),
    d: (id) => user(id, at(17, 3), 'd'),
    e: (id) => assistant(id, at(17, 4), 'e'),
    f: (id) => user(id, at(17, 5), 'f'),
    g: (id) => assistant(id, at(17, 6), 'g'),
  }
  const build = (id: string, keys: string) => [...keys].map((k) => rec[k]!(id))
  writeSession(A, build(A, 'abdefg'))
  writeSession(B, build(B, 'abcde'))
  writeSession(C, build(C, 'acde'))

  const r = run([A, B, C])

  expect(r.code, r.stderr).toBe(0)
  expect(r.data.forks).toEqual([
    { parent: A, child: B, at: at(17, 4), shared: 4 },
    { parent: B, child: C, at: at(17, 4), shared: 4 },
  ])
})

test('the card and table list handoffs whose other end is outside the graph', () => {
  const r = run([ORIGIN])
  const page = renderPage(r.html, `card=${ORIGIN.slice(0, 8)}`)

  expect(r.code, r.stderr).toBe(0)
  expect(r.data.handoffs).toMatchObject([{ file: 'widget-build.md', from: ORIGIN, consumers: [{ session: CLOSER, at: at(4, 0) }] }])
  expect(page.card).toContain(`→ ${CLOSER.slice(0, 8)} (вне графа): widget-build.md`)
  expect(page.table).toContain(`→ ${CLOSER.slice(0, 8)} (вне графа)`)
  expect(page.svg).not.toContain('class="ho"')
})

test('a pickup into a session that already existed puts it under the handoff source', () => {
  const OLD = 'abababab-0000-4000-8000-000000000031'
  const SRC = 'abababab-0000-4000-8000-000000000032'
  writeSession(OLD, [user(OLD, at(18, 0), 'old work'), assistant(OLD, at(18, 1), 'done old'), command(OLD, at(20, 0), 'handoff-pickup'), assistant(OLD, at(20, 1), 'picked up')])
  writeSession(SRC, [user(SRC, at(19, 0), 'plan'), assistant(SRC, at(19, 1), 'planned')])
  writeHandoff('late-pickup.md', SRC, [OLD], [at(20, 0)], at(19, 2))

  const page = renderPage(run([OLD, SRC]).html, 'all')

  expect(page.rows).toEqual([SRC, OLD])
  expect(page.groups).toBe(1)
  expect(page.svg).toContain('class="ho"')
})

test('a range that starts after the source worked keeps the source row so the handoff arrow stays', () => {
  const SRC = 'abababab-0000-4000-8000-000000000033'
  const DST = 'abababab-0000-4000-8000-000000000034'
  writeSession(SRC, [user(SRC, '2026-10-01T10:00:00.000Z', 'plan'), assistant(SRC, '2026-10-01T10:01:00.000Z', 'planned')])
  writeSession(DST, [command(DST, '2026-12-10T10:00:00.000Z', 'handoff-pickup'), assistant(DST, '2026-12-12T10:00:00.000Z', 'built')])
  writeHandoff('long.md', SRC, [DST], ['2026-12-10T10:00:00.000Z'], '2026-10-01T10:02:00.000Z')

  const r = run([SRC, DST])
  const page = renderPage(r.html, '1m')

  expect(r.code, r.stderr).toBe(0)
  expect(page.rows).toEqual([SRC, DST])
  expect(page.svg).toContain('class="ho"')
  expect(page.svg).toContain('работа до 1 октября')
})

test('reads sessions, rollouts, Paseo titles and handoffs from CLAUDE_CONFIG_DIR, CODEX_HOME and PASEO_HOME', () => {
  const alt = join(home, 'alt')
  const ALT = 'abababab-0000-4000-8000-000000000035'
  const ALT_CODEX = '01a28600-0000-7000-8000-000000000005'
  const claudeDir = join(alt, 'claude', 'projects', slug(workDir))
  mkdirSync(claudeDir, { recursive: true })
  writeFileSync(join(claudeDir, `${ALT}.jsonl`), [user(ALT, at(20, 0), 'alt work'), assistant(ALT, at(20, 1), 'ok')].map((x) => JSON.stringify(x)).join('\n') + '\n')
  const codexDir = join(alt, 'codex', 'sessions', '2026', '11', '20')
  mkdirSync(codexDir, { recursive: true })
  writeFileSync(
    join(codexDir, `rollout-2026-11-20T10-00-00-${ALT_CODEX}.jsonl`),
    [{ timestamp: at(20, 2), type: 'session_meta', payload: { id: ALT_CODEX, cwd: workDir } }, codexMessage(at(20, 3), 'user', 'codex alt'), codexMessage(at(20, 4), 'assistant', 'ok')]
      .map((x) => JSON.stringify(x))
      .join('\n') + '\n',
  )
  mkdirSync(join(alt, 'paseo', 'agents', 'p'), { recursive: true })
  writeFileSync(join(alt, 'paseo', 'agents', 'p', 'a.json'), JSON.stringify({ title: 'Alt agent', updatedAt: at(20, 0), runtimeInfo: { sessionId: ALT } }))
  mkdirSync(join(alt, 'claude', 'handoffs', 'x'), { recursive: true })
  writeFileSync(join(alt, 'claude', 'handoffs', 'x', 'alt.md'), `---\nstatus: consumed\ncreated_by: claude:${ALT}\ncreated_at: ${at(20, 1)}\nconsumed_by: [codex:${ALT_CODEX}]\nconsumed_at: [${at(20, 3)}]\n---\n\n# Init: alt\n`)

  const r = run([ALT, ALT_CODEX], { CLAUDE_CONFIG_DIR: join(alt, 'claude'), CODEX_HOME: join(alt, 'codex'), PASEO_HOME: join(alt, 'paseo') })

  expect(r.code, r.stderr).toBe(0)
  expect(nodeOf(r.data, ALT)).toMatchObject({ paseoTitle: 'Alt agent', lastWork: at(20, 1) })
  expect(nodeOf(r.data, ALT_CODEX)).toMatchObject({ provider: 'codex', lastWork: at(20, 4) })
  expect(r.data.handoffs).toMatchObject([{ file: 'alt.md', from: ALT, consumers: [{ session: ALT_CODEX, at: at(20, 3) }] }])
})

test('when the working directory cannot be recovered the resume command has no directory and the folder name is only text', () => {
  const GONE = 'abababab-0000-4000-8000-000000000036'
  const gone = join(home, 'gone', "x'; rm -rf ~")
  writeSession(GONE, [{ ...user(GONE, at(20, 0), 'hi'), cwd: gone }, { ...assistant(GONE, at(20, 1), 'hello'), cwd: gone }], gone)

  const r = run([GONE])
  const page = renderPage(r.html, `card=${GONE.slice(0, 8)}`)

  expect(r.code, r.stderr).toBe(0)
  expect(nodeOf(r.data, GONE)).toMatchObject({ resume: `claude --resume ${GONE}`, resumeCwd: '', resumeUnknownDirs: [slug(gone)] })
  expect(page.card).toContain(`<code>claude --resume ${GONE}</code>`)
  expect(page.card).toContain(`папка неизвестна, команду запускай из неё; транскрипт лежит в ${slug(gone)}`)
})

test('--current only highlights the row: a probe-only current session has no bar and a current late close stays a late close', () => {
  const PROBE = 'abababab-0000-4000-8000-000000000040'
  writeSession(PROBE, [command(PROBE, at(20, 0), 'session-status'), assistant(PROBE, at(20, 1), 'status report')])

  const probe = run([CLOSER, '--current', PROBE])
  const closer = run([CLOSER, '--current', CLOSER])
  const page = renderPage(closer.html, 'all')

  expect(probe.code, probe.stderr).toBe(0)
  expect(nodeOf(probe.data, PROBE)).toMatchObject({ lastWork: null, touched: at(20, 1) })
  expect(nodeOf(closer.data, CLOSER)).toMatchObject({ lastWork: at(4, 1), closedAt: at(9, 0), closedBy: 'done' })
  expect(page.svg).toMatch(new RegExp(`data-id="${CLOSER}"><rect [^>]*/><text x="8" y="\\d+" font-weight="700">`))
})

test('a task notification turn in a Claude session is not work, so a later /done is still a late close', () => {
  const NOTE = 'abababab-0000-4000-8000-000000000041'
  writeSession(NOTE, [
    user(NOTE, at(16, 0), 'build it'),
    assistant(NOTE, at(16, 1), 'built'),
    user(NOTE, at(17, 0), '<task-notification>background agent finished</task-notification>'),
    assistant(NOTE, at(17, 1), 'The agent reports success.'),
    { type: 'assistant', uuid: `${NOTE}-tool`, timestamp: at(17, 2), sessionId: NOTE, isSidechain: false, cwd: workDir, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
    user(NOTE, at(17, 3), [{ type: 'tool_result', tool_use_id: 't1', content: 'out' }]),
    command(NOTE, at(20, 0), 'done'),
    assistant(NOTE, at(20, 1), 'closed'),
  ])

  const r = run([NOTE])

  expect(r.code, r.stderr).toBe(0)
  expect(nodeOf(r.data, NOTE)).toMatchObject({ lastWork: at(16, 1), closedAt: at(20, 0), closedBy: 'done', lastUserAt: at(16, 0) })
})

test('checkedThrough is compared with the exact time of the last owner message, and a message without a time leaves the summary unverified', () => {
  const EXACT = 'abababab-0000-4000-8000-000000000042'
  const NO_TS = 'abababab-0000-4000-8000-000000000043'
  const PROBE = 'abababab-0000-4000-8000-000000000044'
  writeSession(EXACT, [user(EXACT, '2026-11-21T10:00:55.000Z', 'last words'), assistant(EXACT, '2026-11-21T10:01:30.000Z', 'ok')])
  writeSession(NO_TS, [{ ...user(NO_TS, '', 'untimed'), timestamp: undefined }, assistant(NO_TS, at(21, 5), 'ok')])
  writeSession(PROBE, [command(PROBE, at(21, 10), 'session-status'), assistant(PROBE, at(21, 11), 'status')])
  const summaries = join(home, 'summaries.json')
  writeFileSync(
    summaries,
    JSON.stringify({
      [EXACT]: { done: 'x', checkedThrough: '2026-11-21T10:00:05.000Z' },
      [NO_TS]: { done: 'y', checkedThrough: at(21, 5) },
      [PROBE]: { done: 'z', checkedThrough: at(21, 11) },
    }),
  )

  const r = run([EXACT, NO_TS, PROBE, '--summaries', summaries])

  expect(r.code, r.stderr).toBe(0)
  expect(r.html).toContain(`"${EXACT}":{"done":"x","unverified":true}`)
  expect(r.html).toContain(`"${NO_TS}":{"done":"y","unverified":true}`)
  expect(r.html).toContain(`"${PROBE}":{"done":"z","checkedThrough":"${at(21, 11)}"}`)
  expect(r.stderr).toContain(`checkedThrough 2026-11-21T10:00:05.000Z is before the last owner message 2026-11-21T10:00:55.000Z`)
  expect(r.stderr).toContain(`summary ${NO_TS}: the last owner message has no timestamp`)
})

test('copies with the same record times and types but different texts are not forks', () => {
  const P = 'abababab-0000-4000-8000-000000000045'
  const Q = 'abababab-0000-4000-8000-000000000046'
  writeSession(P, [user(P, at(22, 0), 'alpha'), assistant(P, at(22, 1), 'one'), user(P, at(22, 2), 'x'), assistant(P, at(22, 3), 'p only')])
  writeSession(Q, [user(Q, at(22, 0), 'beta'), assistant(Q, at(22, 1), 'two'), user(Q, at(22, 2), 'y'), assistant(Q, at(22, 4), 'q only')])

  const explicit = run([P, Q])
  const expanded = run([P, '--expand'])

  expect(explicit.code, explicit.stderr).toBe(0)
  expect(explicit.data.forks).toEqual([])
  expect(expanded.data.nodes.map((n: { id: string }) => n.id)).toEqual([P])
})

test('ripgrep configuration from the environment or a .env in the working directory does not change --expand', () => {
  const rc = join(home, 'rgrc')
  writeFileSync(rc, '--max-count=0\n')
  const cwd = join(home, 'project-with-env')
  mkdirSync(cwd, { recursive: true })
  writeFileSync(join(cwd, '.env'), `RIPGREP_CONFIG_PATH=${rc}\n`)
  const ids = (r: ReturnType<typeof run>) => r.data.nodes.map((n: { id: string }) => n.id).sort()

  const fromEnv = run([ORIGIN, '--expand'], { RIPGREP_CONFIG_PATH: rc })
  const fromDotEnv = run([ORIGIN, '--expand'], {}, cwd)

  expect(fromEnv.code, fromEnv.stderr).toBe(0)
  expect(ids(fromEnv)).toEqual([ORIGIN, FORK, FORK2, CLOSER].sort())
  expect(ids(fromDotEnv)).toEqual([ORIGIN, FORK, FORK2, CLOSER].sort())
})

test('a sub-family joins its family through whichever member has a confirmed pair and is re-rooted there', () => {
  const ts = (n: number) => `2026-11-01T10:${String(n).padStart(2, '0')}:00.000Z`
  const key = (n: number, type: string) => `${ts(n)}|${type}|r${n}`
  const session = (id: string, seq: string[]): ForkSession => ({
    node: { id, provider: 'claude', start: keyTs(seq[0]!) },
    seq,
    work: seq.map(() => true),
    text: seq.map((k) => (k.split('|')[1] === 'user' ? k : '')),
    lineTs: [],
  })
  const tail = (from: number, n: number) => Array.from({ length: n }, (_, i) => key(from + i, 'assistant'))
  const A = session('a', [key(0, 'user'), key(1, 'assistant'), ...tail(10, 8)])
  const B = session('b', [key(2, 'user'), key(0, 'user'), key(3, 'assistant')])
  const C = session('c', [key(1, 'assistant'), key(2, 'user'), key(3, 'assistant'), ...tail(30, 4)])
  const warnings: string[] = []

  const edges = claudeForks([A, B, C], (m) => warnings.push(m))

  expect(warnings).toEqual([])
  expect(edges.map((e) => [e.parent, e.child])).toEqual([
    ['b', 'c'],
    ['a', 'b'],
  ])
})

test('--expand finds a copy that lacks the seed\'s first record by the next early records', () => {
  const S = 'abababab-0000-4000-8000-000000000047'
  const K = 'abababab-0000-4000-8000-000000000048'
  const common = (id: string) => [user(id, at(23, 1), 'start'), assistant(id, at(23, 2), 'ok'), user(id, at(23, 3), 'go')]
  writeSession(S, [user(S, at(23, 0), 'preamble only in the seed'), ...common(S), assistant(S, at(23, 4), 'seed work')])
  writeSession(K, [...common(K), assistant(K, at(23, 5), 'copy work')])

  const r = run([S, '--expand'])

  expect(r.code, r.stderr).toBe(0)
  expect(r.data.nodes.map((n: { id: string }) => n.id).sort()).toEqual([S, K])
  expect(r.data.forks).toHaveLength(1)
})

test('a Codex start comes only from conversation messages: a notification before the first request does not set it', () => {
  const NOTIFIED = '01a28600-0000-7000-8000-000000000010'
  const SILENT = '01a28600-0000-7000-8000-000000000011'
  writeRollout(NOTIFIED, at(22, 0), [
    codexMessage(at(22, 1), 'user', `Agent ${UUID_AGENT} (worker) finished.`),
    codexMessage(at(22, 2), 'assistant', 'noted'),
    codexMessage(at(22, 3), 'user', 'do the port'),
    codexMessage(at(22, 4), 'assistant', 'ported'),
  ])
  writeRollout(SILENT, at(22, 10), [codexMessage(at(22, 11), 'user', `Agent ${UUID_AGENT} (worker) finished.`), codexMessage(at(22, 12), 'assistant', 'No response requested.')])

  const r = run([NOTIFIED, SILENT])
  const card = renderPage(r.html, `card=${SILENT}`).card

  expect(r.code, r.stderr).toBe(0)
  expect(nodeOf(r.data, NOTIFIED)).toMatchObject({ start: at(22, 3), created: at(22, 0), lastWork: at(22, 4) })
  expect(nodeOf(r.data, SILENT)).toMatchObject({ start: '', created: at(22, 10), lastWork: null })
  expect(card).toContain('2026-11-22 10:10 · без работы')
})

test('one consumed_by entry with several sessions leaves every consumer time unknown', () => {
  const h = parseHandoff(
    '/x/h.md',
    'h.md',
    `---\ncreated_by: ${ORIGIN}\ncreated_at: ${at(1, 0)}\nconsumed_by: ["claude:${CLOSER} claude:${NEXT}", codex:${CODEX}]\nconsumed_at: [${at(2, 0)}, ${at(3, 0)}]\n---\n# Title\n`,
  )

  expect(h).toMatchObject({ consumedBy: [{ id: CLOSER }, { id: NEXT }, { id: CODEX }], consumedAt: [null, null, null] })
})

test('the card and table keep the handoff participants from the frontmatter when the arrow is routed to the main line', () => {
  writeSession(NEXT, [user(NEXT, at(12, 0), 'next step'), assistant(NEXT, at(12, 1), 'done next')])
  writeHandoff('early.md', FORK, [NEXT], [at(12, 0)], at(1, 3))

  const r = run([ORIGIN, FORK, FORK2, NEXT])
  const forkCard = renderPage(r.html, `card=${FORK.slice(0, 8)}`)
  const originCard = renderPage(r.html, `card=${ORIGIN.slice(0, 8)}`).card
  const row = (id: string) => forkCard.table.split('<tr>').find((x) => x.includes(id))!

  expect(r.code, r.stderr).toBe(0)
  expect(forkCard.card).toContain(`→ ${NEXT.slice(0, 8)}: early.md`)
  expect(originCard).not.toContain('early.md')
  expect(row(FORK)).toContain(`→ ${NEXT.slice(0, 8)}`)
  expect(row(ORIGIN)).not.toContain(`→ ${NEXT.slice(0, 8)}`)
  expect(forkCard.svg).toContain('стрелка из основной линии')
})

test('a pickup into a session that already existed ends the arrow at the pickup time even right next to the bar start', () => {
  const OLD = 'abababab-0000-4000-8000-000000000049'
  const SRC = 'abababab-0000-4000-8000-000000000050'
  writeSession(SRC, [user(SRC, '2026-10-01T04:00:00.000Z', 'plan'), assistant(SRC, '2026-10-01T04:30:00.000Z', 'planned')])
  writeSession(OLD, [
    user(OLD, '2026-10-01T00:00:00.000Z', 'old work'),
    assistant(OLD, '2026-10-01T00:10:00.000Z', 'done old'),
    command(OLD, '2026-10-01T10:00:00.000Z', 'handoff-pickup'),
    assistant(OLD, '2026-11-29T10:00:00.000Z', 'picked up'),
  ])
  writeHandoff('pickup.md', SRC, [OLD], ['2026-10-01T10:00:00.000Z'], '2026-10-01T04:40:00.000Z')

  const page = renderPage(run([OLD, SRC]).html, 'all')
  const begin = Date.parse('2026-10-01T00:00:00.000Z')
  const end = Date.parse('2026-11-30T00:00:00.000Z')
  const x = (t: string) => 360 + ((Date.parse(t) - begin) / (end - begin)) * 1060
  const path = page.svg.match(/<g class="ho"[^>]*><path d="([^"]+)"/)![1]!
  const last = path.match(/H(\S+) V\S+$/)!

  expect(x('2026-10-01T10:00:00.000Z') - x('2026-10-01T00:00:00.000Z')).toBeLessThan(12)
  expect(Number(last[1])).toBeCloseTo(x('2026-10-01T10:00:00.000Z'), 6)
})

test('«Всё» keeps a no-work row older than every bar, and a short range keeps the source of a visible open handoff', () => {
  const PROBE = 'abababab-0000-4000-8000-000000000051'
  const SRC = 'abababab-0000-4000-8000-000000000052'
  const DST = 'abababab-0000-4000-8000-000000000053'
  writeSession(PROBE, [command(PROBE, '2026-09-01T10:00:00.000Z', 'session-status'), assistant(PROBE, '2026-09-01T10:01:00.000Z', 'status')])
  writeSession(SRC, [user(SRC, '2026-10-01T10:00:00.000Z', 'plan'), assistant(SRC, '2026-10-01T10:01:00.000Z', 'planned')])
  writeSession(DST, [user(DST, '2026-12-10T10:00:00.000Z', 'other work'), assistant(DST, '2026-12-12T10:00:00.000Z', 'built')])
  const dir = join(home, '.agents', 'handoffs', slug(workDir))
  writeFileSync(join(dir, 'open.md'), `---\nstatus: open\ncreated_by: claude:${SRC}\ncreated_at: 2026-12-11T10:00:00.000Z\n---\n\n# Init: later\n`)

  const r = run([PROBE, SRC, DST])
  const all = renderPage(r.html, 'all')
  const month = renderPage(r.html, '1m')

  expect(r.code, r.stderr).toBe(0)
  expect(all.rows).toContain(PROBE)
  expect(all.svg).toContain('без работы')
  expect(month.rows).toContain(SRC)
  expect(month.rows).not.toContain(PROBE)
  expect(month.svg).toContain('class="ho-open"')
})
