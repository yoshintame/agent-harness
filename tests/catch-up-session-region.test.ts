import { afterEach, beforeEach, expect, test } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
    assistant(BUILDER, '2026-11-21T09:01:00.000Z', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'git add src/widget-x && git commit -qm "feat: strip"' } }], { cwd: altDir, gitBranch: 'feat/widget-x' }),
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
  const proc = Bun.spawnSync(['bun', script, ...args], { env: { ...process.env, HOME: home, TMPDIR: home }, stdout: 'pipe', stderr: 'pipe' })
  const region = args.includes('--branch') ? 'branches' : 'sessions'
  return { code: proc.exitCode, out: report(proc.stdout.toString(), region), stderr: proc.stderr.toString() }
}

function report(stdout: string, region: string): string {
  if (stdout === '') return ''
  expect(stdout).toMatch(new RegExp(`^${home}/catch-up-${region}-[0-9a-f]{12}\\.md\n$`))
  return readFileSync(stdout.trimEnd(), 'utf8')
}

function section(out: string, heading: string): string {
  const start = out.indexOf(`## ${heading}`)
  const next = out.indexOf('\n## ', start + 1)
  return out.slice(start, next < 0 ? undefined : next)
}

test('links the handoff chain creator to the open consumer and flags the chain OPEN', () => {
  const r = run(['widget-x', 'TICKET-7', '--branch', 'feat/widget-x'])

  expect(r.code, r.stderr).toBe(0)
  expect(section(r.out, '2. Handoff chains')).toBe(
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
  const branch = section(r.out, '3. Branch owners')

  expect(branch).toContain('- created by: bbbbbbbb 🔴 «impl/widget-land» at 2026-11-21 09:01 — HEAD switched into it from `lucky-otter`\n')
  expect(branch).toContain('- touched last: bbbbbbbb 🔴 «impl/widget-land» at 2026-11-21 09:04 (probe turns ignored)\n')
  expect(branch).toContain(`| ${BUILDER} | 🔴 impl/widget-land | 0 | 6 | 1 | 0 | 1 | 0 | 2026-11-21 09:01 | 2026-11-30 08:01 |`)
})

test('reports the open session as waiting on the user with its work-time activity and a resolvable resume command', () => {
  const r = run(['widget-x', 'TICKET-7', '--branch', 'feat/widget-x'])
  const unfinished = section(r.out, '4. Unfinished')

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

  expect(section(r.out, '4. Unfinished')).toContain(
    `### 🟡 ask/widget-compare — ${ASKER}\n- last work: 2026-11-22 10:02 · last speaker: user (no reply: interrupted mid-turn)\n`,
  )
})

test('dedupes hardlinked transcripts, lists every project dir and attributes subagent hits to the parent', () => {
  const r = run(['widget-x', 'TICKET-7', '--branch', 'feat/widget-x'])
  const row = r.out.split('\n').find((l) => l.startsWith(`| ${BUILDER} |`))

  expect(row).toBe(
    `| ${BUILDER} | 🔴 impl/widget-land | 🔴 | ${[slug(altDir), slug(workDir)].sort().join('<br>')} | 2026-11-21 09:00 | 2026-11-21 09:04 | 2026-11-30 08:01 (/session-status) | 0/0/1/1/0/2 (1) | widget-x, TICKET-7 · path 2 | assistant (waiting on the user) |`,
  )
})

test('keeps a single incidental mention out of the core table and the unfinished list', () => {
  const r = run(['widget-x', 'TICKET-7'])

  expect(section(r.out, '1. Sessions')).toContain(`### Peripheral (1: one substring, few path hits — likely incidental)\n- ${BYSTANDER} · last hit 2026-11-25 10:00 · widget-x · 0/0/0/0/0/1\n`)
  expect(r.out.split('\n').some((l) => l.startsWith(`| ${BYSTANDER} |`))).toBe(false)
  expect(section(r.out, '4. Unfinished')).not.toContain(BYSTANDER)
})

test('drops an excluded session from the tables while keeping it visible in chains', () => {
  const r = run(['widget-x', 'TICKET-7', '--exclude', BUILDER])

  expect(r.out.split('\n').some((l) => l.startsWith(`| ${BUILDER} |`))).toBe(false)
  expect(section(r.out, '4. Unfinished')).not.toContain(`### 🔴 impl/widget-land`)
  expect(section(r.out, '2. Handoff chains')).toContain('→ bbbbbbbb 🔴 «impl/widget-land» [excluded]')
})

test('rejects a call without substrings or branches', () => {
  const r = run([])

  expect(r.code).toBe(2)
  expect(r.stderr).toContain('need at least one substring or --branch')
})

const RENAMER = 'eeeeeeee-0000-4000-8000-000000000005'
const FORKER = 'ffffffff-0000-4000-8000-000000000006'
const WT_CREATOR = '11111111-0000-4000-8000-000000000007'
const GREPPER = '22222222-0000-4000-8000-000000000008'
const SOLO = '33333333-0000-4000-8000-000000000009'
const MENTIONER = '44444444-0000-4000-8000-00000000000a'
const CODEX = '55555555-0000-4000-8000-00000000000b'
const WRAPPER = '66666666-0000-4000-8000-00000000000c'

function bash(id: string, ts: string, toolId: string, command: string, output: string, extra: object = {}) {
  return [
    assistant(id, ts, [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command } }], extra),
    user(id, ts.replace(/:00\.000Z$/, ':30.000Z'), [{ type: 'tool_result', tool_use_id: toolId, content: output }], extra),
  ]
}

function branchSection(out: string, branch: string): string {
  const start = out.indexOf(`### \`${branch}\``)
  const end = out.indexOf('\n### ', start + 1)
  const stop = out.indexOf('\n## ', start + 1)
  return out.slice(start, [end, stop].filter((i) => i > 0).sort((a, b) => a - b)[0])
}

function rowOf(out: string, branch: string, id: string): string | undefined {
  return branchSection(out, branch).split('\n').find((l) => l.startsWith(`| ${id} |`))
}

test('only the new-branch argument of a create or rename command makes a session the branch creator', () => {
  writeSession(slug(workDir), RENAMER, [
    user(RENAMER, '2026-11-19T08:00:00.000Z', 'rename the old branch'),
    ...bash(RENAMER, '2026-11-19T08:01:00.000Z', 'r1', 'git branch -m feat/widget-x feat/renamed', ''),
    title(RENAMER, '🟢 ops/rename'),
  ])
  writeSession(slug(workDir), FORKER, [
    user(FORKER, '2026-11-19T09:00:00.000Z', 'fork a follow-up'),
    ...bash(FORKER, '2026-11-19T09:01:00.000Z', 'f1', 'git checkout -b feat/widget-x-followup feat/widget-x', "Switched to a new branch 'feat/widget-x-followup'"),
    title(FORKER, '🟢 ops/fork'),
  ])
  writeSession(slug(workDir), WT_CREATOR, [
    user(WT_CREATOR, '2026-11-20T08:00:00.000Z', 'start the branch'),
    ...bash(WT_CREATOR, '2026-11-20T08:01:00.000Z', 'w1', 'cd ~/proj && wt switch --create feat/widget-x -b main -x claude', ''),
    title(WT_CREATOR, '🟢 ops/start'),
  ])

  const r = run(['widget-x', 'TICKET-7', '--branch', 'feat/widget-x', '--branch', 'feat/renamed'])
  expect(r.code, r.stderr).toBe(0)

  expect(branchSection(r.out, 'feat/widget-x')).toContain('- created by: 11111111 🟢 «ops/start» at 2026-11-20 08:01 — explicit create/rename command\n')
  expect(rowOf(r.out, 'feat/widget-x', RENAMER)).toBe(`| ${RENAMER} | 🟢 ops/rename | 0 | 0 | 0 | 1 | 0 | 0 | 2026-11-19 08:01 | 2026-11-19 08:01 |`)
  expect(rowOf(r.out, 'feat/widget-x', FORKER)).toBe(`| ${FORKER} | 🟢 ops/fork | 0 | 0 | 0 | 1 | 0 | 0 | 2026-11-19 09:01 | 2026-11-19 09:01 |`)
  expect(branchSection(r.out, 'feat/renamed')).toContain('- created by: eeeeeeee 🟢 «ops/rename» at 2026-11-19 08:01 — explicit create/rename command\n')
})

test('commit and create markers count only in the output of a git command that writes the branch', () => {
  writeSession(slug(workDir), GREPPER, [
    user(GREPPER, '2026-12-01T10:00:00.000Z', 'find who worked on feat/widget-x'),
    ...bash(GREPPER, '2026-12-01T10:01:00.000Z', 'g1', 'rg -n -F "feat/widget-x" notes', "[feat/widget-x abc1234] feat: strip\nSwitched to a new branch 'feat/widget-x'\n[feat/solo 1234abc] wip"),
    title(GREPPER, '🔴 ask/who-did-it'),
  ])
  writeSession(slug(workDir), SOLO, [
    user(SOLO, '2026-11-26T10:00:00.000Z', 'commit the wip'),
    ...bash(SOLO, '2026-11-26T10:01:00.000Z', 's1', 'git commit -qam wip', '[feat/solo 1234abc] wip\n 1 file changed'),
    title(SOLO, '🟢 impl/solo'),
  ])

  writeSession(slug(workDir), WRAPPER, [
    user(WRAPPER, '2026-11-27T10:00:00.000Z', 'commit through the wrapper'),
    ...bash(WRAPPER, '2026-11-27T10:01:00.000Z', 'c1', 'cd /w; git-commit-atomic -C "$PWD" --no-edit "wip"', 'hook output\n[feat/wrapped 5678abc] wip'),
    title(WRAPPER, '🟢 impl/wrapped'),
  ])

  const r = run(['widget-x', 'TICKET-7', '--branch', 'feat/widget-x', '--branch', 'feat/solo', '--branch', 'feat/wrapped'])
  expect(r.code, r.stderr).toBe(0)

  const widget = branchSection(r.out, 'feat/widget-x')
  expect(widget).toContain('- created by: bbbbbbbb 🔴 «impl/widget-land» at 2026-11-21 09:01 — HEAD switched into it from `lucky-otter`\n')
  expect(widget).toContain('- touched last: bbbbbbbb 🔴 «impl/widget-land» at 2026-11-21 09:04 (probe turns ignored)\n')
  expect(rowOf(r.out, 'feat/widget-x', GREPPER)).toBe(`| ${GREPPER} | 🔴 ask/who-did-it | 0 | 0 | 0 | 1 | 1 | 1 | 2026-12-01 10:00 | 2026-12-01 10:01 |`)
  const solo = branchSection(r.out, 'feat/solo')
  expect(solo).toContain('- created by: 33333333 🟢 «impl/solo» at 2026-11-26 10:01 — earliest session committing to it\n')
  expect(solo).toContain('- touched last: 33333333 🟢 «impl/solo» at 2026-11-26 10:01 (probe turns ignored)\n')
  expect(branchSection(r.out, 'feat/wrapped')).toContain('- created by: 66666666 🟢 «impl/wrapped» at 2026-11-27 10:01 — earliest session committing to it\n')
  expect(rowOf(r.out, 'feat/solo', GREPPER)).toBe(`| ${GREPPER} | 🔴 ask/who-did-it | 0 | 0 | 0 | 0 | 0 | 1 | 2026-12-01 10:01 | 2026-12-01 10:01 |`)
})

test('a session that only mentions a branch is neither its owner nor core', () => {
  writeSession(slug(workDir), MENTIONER, [
    user(MENTIONER, '2026-11-27T10:00:00.000Z', 'what is on feat/widget-x and feat/ghost?'),
    ...bash(MENTIONER, '2026-11-27T10:01:00.000Z', 'm1', 'git log --oneline feat/widget-x', 'abc1234 feat: strip'),
    assistant(MENTIONER, '2026-11-27T10:02:00.000Z', [{ type: 'text', text: 'feat/ghost does not exist yet.' }]),
    title(MENTIONER, '🔴 ask/branches'),
  ])

  const r = run(['widget-x', 'TICKET-7', '--branch', 'feat/widget-x', '--branch', 'feat/ghost'])
  expect(r.code, r.stderr).toBe(0)

  expect(r.out.split('\n').some((l) => l.startsWith(`| ${MENTIONER} | 🔴 ask/branches | 🔴 |`))).toBe(false)
  expect(section(r.out, '4. Unfinished')).not.toContain(MENTIONER)
  expect(branchSection(r.out, 'feat/ghost')).toBe(
    [
      '### `feat/ghost`',
      '- owner: not found',
      '- weak mentions only: 44444444 🔴 «ask/branches» at 2026-11-27 10:00',
      '',
      '| session | title | create | in-branch records | commits | commands | mentions | output-only | first | last |',
      '|---|---|---|---|---|---|---|---|---|---|',
      `| ${MENTIONER} | 🔴 ask/branches | 0 | 0 | 0 | 0 | 2 | 0 | 2026-11-27 10:00 | 2026-11-27 10:02 |`,
      '',
    ].join('\n'),
  )
})

test('markdown notes without created_by in the handoff dirs are not handoffs', () => {
  const handoffDir = join(home, '.agents', 'handoffs', slug(workDir))
  writeFileSync(join(handoffDir, 'context-notes.md'), '---\nstatus: active\n---\n\nwidget-x and TICKET-7 context\n')

  const r = run(['widget-x', 'TICKET-7'])
  expect(r.code, r.stderr).toBe(0)
  expect(r.out).not.toContain('context-notes.md')
  expect(section(r.out, '2. Handoff chains')).toContain('### Chain 1 — OPEN\n')
  expect(section(r.out, '2. Handoff chains')).not.toContain('### Chain 2')
})

test('a chain that ends in a codex session is UNKNOWN, not OPEN', () => {
  const handoffDir = join(home, '.agents', 'handoffs', slug(workDir))
  writeFileSync(
    join(handoffDir, 'widget-polish.md'),
    `---\nstatus: consumed\ncreated_by: claude:${BUILDER}\ncreated_at: 2026-11-21T09:05:00.000Z\nconsumed_by: [codex:${CODEX}]\n---\n\n# Polish widget-x\n`,
  )

  const r = run(['widget-x', 'TICKET-7'])
  expect(r.code, r.stderr).toBe(0)
  expect(section(r.out, '2. Handoff chains')).toBe(
    [
      '## 2. Handoff chains',
      '### Chain 1 — UNKNOWN',
      `- aaaaaaaa 🟢 «impl/widget-strip» → \`widget-land.md\` (consumed, 2026-11-20 10:03) → bbbbbbbb 🔴 «impl/widget-land»`,
      `  - ${join(handoffDir, 'widget-land.md')}`,
      `- bbbbbbbb 🔴 «impl/widget-land» → \`widget-polish.md\` (consumed, 2026-11-21 09:05) → 55555555 codex (unknown)`,
      `  - ${join(handoffDir, 'widget-polish.md')}`,
      '- UNKNOWN because: last link 55555555 codex (unknown)',
      '',
    ].join('\n'),
  )
})

test('a missing ripgrep is a clear error, not a stack trace', () => {
  const bin = join(home, 'bin')
  mkdirSync(bin)
  symlinkSync(process.execPath, join(bin, 'bun'))
  const proc = Bun.spawnSync([process.execPath, script, 'widget-x'], { env: { ...process.env, HOME: home, PATH: bin }, stdout: 'pipe', stderr: 'pipe' })

  expect(proc.stderr.toString()).toBe('session-region: ripgrep (rg) is required\n')
  expect(proc.exitCode).toBe(1)
})

test('a chain pulls in upstream handoffs that match nothing themselves', () => {
  const ORIGIN = '77777777-0000-4000-8000-00000000000d'
  const MIDDLE = '88888888-0000-4000-8000-00000000000e'
  const handoffDir = join(home, '.agents', 'handoffs', slug(workDir))
  writeFileSync(
    join(handoffDir, 'prep.md'),
    `---\nstatus: consumed\ncreated_by: claude:${ORIGIN}\ncreated_at: 2026-11-18T10:00:00.000Z\nconsumed_by: [claude:${MIDDLE}]\n---\n\n# Prep\n`,
  )
  writeFileSync(
    join(handoffDir, 'mid.md'),
    `---\nstatus: consumed\ncreated_by: claude:${MIDDLE}\ncreated_at: 2026-11-19T10:00:00.000Z\nconsumed_by: [claude:${CREATOR}]\n---\n\n# Mid\n`,
  )

  const r = run(['widget-x', 'TICKET-7'])
  expect(r.code, r.stderr).toBe(0)
  expect(section(r.out, '2. Handoff chains').split('\n').filter((l) => l.startsWith('- ') || l.startsWith('###'))).toEqual([
    '### Chain 1 — OPEN',
    '- 77777777 (no transcript) → `prep.md` (consumed, 2026-11-18 10:00) → 88888888 (no transcript)',
    '- 88888888 (no transcript) → `mid.md` (consumed, 2026-11-19 10:00) → aaaaaaaa 🟢 «impl/widget-strip»',
    '- aaaaaaaa 🟢 «impl/widget-strip» → `widget-land.md` (consumed, 2026-11-20 10:03) → bbbbbbbb 🔴 «impl/widget-land»',
    '- OPEN because: last link bbbbbbbb 🔴 «impl/widget-land»',
  ])
})

test('a late task notification and an empty reply move neither the last work nor the quoted answer', () => {
  const NOTIFIED = 'eeeeeeee-0000-4000-8000-000000000005'
  writeSession(slug(workDir), NOTIFIED, [
    user(NOTIFIED, '2026-11-23T10:00:00.000Z', 'check widget-x against TICKET-7'),
    assistant(NOTIFIED, '2026-11-23T10:01:00.000Z', [{ type: 'text', text: 'Checked, all good.' }]),
    user(NOTIFIED, '2026-11-26T10:00:00.000Z', '<task-notification>background agent finished</task-notification>'),
    assistant(NOTIFIED, '2026-11-26T10:01:00.000Z', [{ type: 'text', text: 'No response requested.' }]),
    title(NOTIFIED, '🔴 ask/widget-check'),
  ])

  const r = run(['widget-x', 'TICKET-7'])

  expect(section(r.out, '4. Unfinished')).toContain(
    `### 🔴 ask/widget-check — ${NOTIFIED}\n- last work: 2026-11-23 10:01 · last speaker: assistant (waiting on the user)\n`,
  )
  expect(section(r.out, '4. Unfinished')).toContain('> Checked, all good.')
})

test('agent work after a task notification moves the last work and the quoted answer', () => {
  const NOTIFIED = 'eeeeeeee-0000-4000-8000-000000000006'
  writeSession(slug(workDir), NOTIFIED, [
    user(NOTIFIED, '2026-11-23T10:00:00.000Z', 'check widget-x against TICKET-7'),
    assistant(NOTIFIED, '2026-11-23T10:01:00.000Z', [{ type: 'text', text: 'Launched the checker.' }]),
    user(NOTIFIED, '2026-11-26T10:00:00.000Z', '<task-notification>background agent finished</task-notification>'),
    assistant(NOTIFIED, '2026-11-26T10:01:00.000Z', [{ type: 'text', text: 'The checker found one gap; fixing it.' }]),
    title(NOTIFIED, '🔴 ask/widget-check'),
  ])

  const r = run(['widget-x', 'TICKET-7'])

  expect(section(r.out, '4. Unfinished')).toContain(
    `### 🔴 ask/widget-check — ${NOTIFIED}\n- last work: 2026-11-26 10:01 · last speaker: assistant (waiting on the user)\n`,
  )
  expect(section(r.out, '4. Unfinished')).toContain('> The checker found one gap; fixing it.')
})

test('a message from another agent is not the owner speaking, and the agent reply after it is the last answer', () => {
  const PEERED = 'eeeeeeee-0000-4000-8000-000000000007'
  writeSession(slug(workDir), PEERED, [
    user(PEERED, '2026-11-23T10:00:00.000Z', 'check widget-x against TICKET-7'),
    assistant(PEERED, '2026-11-23T10:01:00.000Z', [{ type: 'text', text: 'Launched the checker.' }]),
    user(PEERED, '2026-11-26T10:00:00.000Z', 'Another Claude session sent a message:\n<agent-message from="a1b2c3">\nchecker done', { isMeta: true, origin: { kind: 'peer' } }),
    assistant(PEERED, '2026-11-26T10:01:00.000Z', [{ type: 'text', text: 'The checker passed.' }]),
    user(PEERED, '2026-11-27T10:00:00.000Z', 'Agent e0e0e0e0-0000-4000-8000-000000000001 (checker) finished.\n\nServer: srv_1'),
    title(PEERED, '🔴 ask/widget-peer'),
  ])

  const r = run(['widget-x', 'TICKET-7'])

  expect(section(r.out, '4. Unfinished')).toContain(
    `### 🔴 ask/widget-peer — ${PEERED}\n- last work: 2026-11-26 10:01 · last speaker: assistant (waiting on the user)\n`,
  )
  expect(section(r.out, '4. Unfinished')).toContain('> The checker passed.')
})
