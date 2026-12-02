import { afterEach, beforeEach, expect, test } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const script = resolve(import.meta.dir, '..', '.apm', 'skills', 'catch-up', 'scripts', 'session-region.ts')

const CREATOR = 'aaaaaaaa-0000-4000-8000-000000000001'
const BUILDER = 'bbbbbbbb-0000-4000-8000-000000000002'
const BYSTANDER = 'cccccccc-0000-4000-8000-000000000003'
const ASKER = 'dddddddd-0000-4000-8000-000000000004'

let home: string
let workDir: string
let altDir: string

const slug = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-')

function user(id: string, ts: string, content: unknown, extra: object = {}) {
  return { type: 'user', uuid: `${id}-${ts}`, timestamp: ts, sessionId: id, isSidechain: false, cwd: workDir, message: { role: 'user', content }, ...extra }
}

function assistant(id: string, ts: string, content: unknown[], extra: object = {}) {
  return { parentUuid: null, isSidechain: false, message: { role: 'assistant', content }, type: 'assistant', uuid: `${id}-${ts}-a`, timestamp: ts, sessionId: id, cwd: workDir, ...extra }
}

function title(id: string, t: string) {
  return { type: 'custom-title', customTitle: t, sessionId: id }
}

function writeSession(dir: string, id: string, records: object[]): string {
  const projectDir = join(home, '.claude', 'projects', dir)
  mkdirSync(projectDir, { recursive: true })
  const file = join(projectDir, `${id}.jsonl`)
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return file
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'catch-up-session-region-')))
  workDir = join(home, 'work', 'proj@front')
  altDir = join(home, 'wt', 'lucky-otter')
  mkdirSync(workDir, { recursive: true })
  mkdirSync(altDir, { recursive: true })

  writeSession(slug(workDir), CREATOR, [
    user(CREATOR, '2026-11-20T10:00:00.000Z', 'build the widget-x strip for TICKET-7'),
    assistant(CREATOR, '2026-11-20T10:01:00.000Z', [
      { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: `${workDir}/src/widget-x/strip.ts`, old_string: 'a', new_string: 'b' } },
    ]),
    assistant(CREATOR, '2026-11-20T10:02:00.000Z', [{ type: 'text', text: 'Handoff written for TICKET-7.' }]),
    title(CREATOR, '🟢 impl/widget-strip'),
  ])

  const builderRecords = [
    user(BUILDER, '2026-11-21T09:00:00.000Z', '<command-message>handoff-pickup</command-message>\n<command-name>/handoff-pickup</command-name>', { cwd: altDir, gitBranch: 'lucky-otter' }),
    assistant(BUILDER, '2026-11-21T09:01:00.000Z', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'git log -- src/widget-x' } }], { cwd: altDir, gitBranch: 'feat/widget-x' }),
    user(BUILDER, '2026-11-21T09:02:00.000Z', [{ type: 'tool_result', tool_use_id: 't2', content: '[feat/widget-x abc1234] feat: strip' }], { cwd: altDir, gitBranch: 'feat/widget-x' }),
    user(BUILDER, '2026-11-21T09:03:00.000Z', 'ship it after TICKET-7 review', { cwd: altDir, gitBranch: 'feat/widget-x' }),
    assistant(BUILDER, '2026-11-21T09:04:00.000Z', [{ type: 'text', text: 'Committed on feat/widget-x. Waiting for your go to land.' }], { cwd: altDir, gitBranch: 'feat/widget-x' }),
    title(BUILDER, '🔴 impl/widget-land'),
    user(BUILDER, '2026-11-30T08:00:00.000Z', '<command-message>session-status</command-message>\n<command-name>/session-status</command-name>', { cwd: altDir, gitBranch: 'feat/widget-x' }),
    assistant(BUILDER, '2026-11-30T08:01:00.000Z', [{ type: 'text', text: 'Status report of an idle session.' }], { cwd: altDir, gitBranch: 'feat/widget-x' }),
  ]
  const builderFile = writeSession(slug(altDir), BUILDER, builderRecords)
  mkdirSync(join(home, '.claude', 'projects', slug(workDir)), { recursive: true })
  linkSync(builderFile, join(home, '.claude', 'projects', slug(workDir), `${BUILDER}.jsonl`))
  const subDir = join(home, '.claude', 'projects', slug(altDir), BUILDER, 'subagents')
  mkdirSync(subDir, { recursive: true })
  writeFileSync(
    join(subDir, 'agent-1.jsonl'),
    JSON.stringify(assistant(BUILDER, '2026-11-21T09:01:30.000Z', [{ type: 'tool_use', id: 's1', name: 'Read', input: { file_path: `${altDir}/src/widget-x/strip.ts` } }], { isSidechain: true, uuid: 'sub-1' })) + '\n',
  )

  writeSession(slug(workDir), BYSTANDER, [
    user(BYSTANDER, '2026-11-25T10:00:00.000Z', 'unrelated chat that happens to say widget-x once'),
    assistant(BYSTANDER, '2026-11-25T10:01:00.000Z', [{ type: 'text', text: 'Noted.' }]),
    title(BYSTANDER, '🔴 ask/unrelated'),
  ])

  writeSession(slug(workDir), ASKER, [
    user(ASKER, '2026-11-22T10:00:00.000Z', 'compare widget-x with TICKET-7 notes'),
    assistant(ASKER, '2026-11-22T10:01:00.000Z', [{ type: 'text', text: 'They match.' }]),
    user(ASKER, '2026-11-22T10:02:00.000Z', 'and the second TICKET-7 widget-x case?'),
    title(ASKER, '🟡 ask/widget-compare'),
  ])

  const handoffDir = join(home, '.agents', 'handoffs', slug(workDir))
  mkdirSync(handoffDir, { recursive: true })
  writeFileSync(
    join(handoffDir, 'widget-land.md'),
    `---\nstatus: consumed\ncreated_by: claude:${CREATOR}\ncreated_at: 2026-11-20T10:03:00.000Z\nconsumed_by: [claude:${BUILDER}]\nconsumed_at: [2026-11-21T09:00:00.000Z]\n---\n\n# Land the strip\n`,
  )
})

afterEach(() => {
  rmSync(home, { force: true, recursive: true })
})

function run(args: string[]) {
  const proc = Bun.spawnSync(['bun', script, ...args], { env: { ...process.env, HOME: home }, stdout: 'pipe', stderr: 'pipe' })
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

function section(out: string, heading: string): string {
  const start = out.indexOf(`## ${heading}`)
  const next = out.indexOf('\n## ', start + 1)
  return out.slice(start, next < 0 ? undefined : next)
}

test('links the handoff chain creator to the open consumer and flags the chain OPEN', () => {
  const r = run(['widget-x', 'TICKET-7', '--branch', 'feat/widget-x'])

  expect(r.code, r.stderr).toBe(0)
  expect(section(r.stdout, '2. Handoff chains')).toBe(
    [
      '## 2. Handoff chains',
      '### Chain 1 — OPEN',
      `- aaaaaaaa 🟢 «impl/widget-strip» → \`widget-land.md\` (consumed, 2026-11-20 10:03) → bbbbbbbb 🔴 «impl/widget-land»`,
      `  - ${join(home, '.agents', 'handoffs', slug(workDir), 'widget-land.md')}`,
      '- OPEN because: last link bbbbbbbb 🔴 «impl/widget-land»',
      '',
    ].join('\n'),
  )
})

test('names the session that switched into the branch as its creator and last toucher, ignoring probe turns', () => {
  const r = run(['widget-x', 'TICKET-7', '--branch', 'feat/widget-x'])
  const branch = section(r.stdout, '3. Branch owners')

  expect(branch).toContain('- created by: bbbbbbbb 🔴 «impl/widget-land» at 2026-11-21 09:01 — HEAD switched into it from `lucky-otter`\n')
  expect(branch).toContain('- touched last: bbbbbbbb 🔴 «impl/widget-land» at 2026-11-21 09:04 (probe turns ignored)\n')
  expect(branch).toContain(`| ${BUILDER} | 🔴 impl/widget-land | 0 | 6 | 1 | 0 | 1 | 0 | 2026-11-21 09:01 | 2026-11-30 08:01 |`)
})

test('reports the open session as waiting on the user with its work-time activity and a resolvable resume command', () => {
  const r = run(['widget-x', 'TICKET-7', '--branch', 'feat/widget-x'])
  const unfinished = section(r.stdout, '4. Unfinished')

  expect(unfinished).toContain(
    [
      `### 🔴 impl/widget-land — ${BUILDER}`,
      '- last work: 2026-11-21 09:04 · touched: 2026-11-30 08:01 (/session-status) · last speaker: assistant (waiting on the user)',
      '- last link of OPEN Chain 1',
      '- worked in branch: `feat/widget-x`',
      '- picked up: `widget-land.md` from aaaaaaaa 🟢 «impl/widget-strip»',
      `- resume: \`cd ${altDir} && claude --resume ${BUILDER}\``,
      `  - also: \`cd ${workDir} && claude --resume ${BUILDER}\``,
      '> Committed on feat/widget-x. Waiting for your go to land.',
    ].join('\n'),
  )
  expect(unfinished).toContain(`### 🟢 impl/widget-strip — ${CREATOR}`)
  expect(unfinished).toContain(`- continued by bbbbbbbb 🔴 «impl/widget-land» via \`widget-land.md\``)
})

test('marks a session whose last real message is from the user as interrupted mid-turn', () => {
  const r = run(['widget-x', 'TICKET-7'])

  expect(section(r.stdout, '4. Unfinished')).toContain(
    `### 🟡 ask/widget-compare — ${ASKER}\n- last work: 2026-11-22 10:02 · last speaker: user (no reply: interrupted mid-turn)\n`,
  )
})

test('dedupes hardlinked transcripts, lists every project dir and attributes subagent hits to the parent', () => {
  const r = run(['widget-x', 'TICKET-7', '--branch', 'feat/widget-x'])
  const row = r.stdout.split('\n').find((l) => l.startsWith(`| ${BUILDER} |`))

  expect(row).toBe(
    `| ${BUILDER} | 🔴 impl/widget-land | 🔴 | ${[slug(altDir), slug(workDir)].sort().join('<br>')} | 2026-11-21 09:00 | 2026-11-21 09:04 | 2026-11-30 08:01 (/session-status) | 0/0/1/1/0/2 (1) | widget-x, TICKET-7 · path 2 | assistant (waiting on the user) |`,
  )
})

test('keeps a single incidental mention out of the core table and the unfinished list', () => {
  const r = run(['widget-x', 'TICKET-7'])

  expect(section(r.stdout, '1. Sessions')).toContain(`### Peripheral (1: one substring, few path hits — likely incidental)\n- ${BYSTANDER} · last hit 2026-11-25 10:00 · widget-x · 0/0/0/0/0/1\n`)
  expect(r.stdout.split('\n').some((l) => l.startsWith(`| ${BYSTANDER} |`))).toBe(false)
  expect(section(r.stdout, '4. Unfinished')).not.toContain(BYSTANDER)
})

test('drops an excluded session from the tables while keeping it visible in chains', () => {
  const r = run(['widget-x', 'TICKET-7', '--exclude', BUILDER])

  expect(r.stdout.split('\n').some((l) => l.startsWith(`| ${BUILDER} |`))).toBe(false)
  expect(section(r.stdout, '4. Unfinished')).not.toContain(`### 🔴 impl/widget-land`)
  expect(section(r.stdout, '2. Handoff chains')).toContain('→ bbbbbbbb 🔴 «impl/widget-land» [excluded]')
})

test('rejects a call without substrings or branches', () => {
  const r = run([])

  expect(r.code).toBe(2)
  expect(r.stderr).toContain('need at least one substring or --branch')
})
