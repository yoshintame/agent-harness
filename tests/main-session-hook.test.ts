import { afterAll, beforeEach, expect, test } from 'bun:test'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const root = join(import.meta.dir, '..')
const read = (path: string) => readFileSync(join(root, path), 'utf8').trimEnd()
const role = read('shared/prompts/main-session.md')
const paseo = read('shared/prompts/paseo.md')
const { hooks } = Bun.TOML.parse(readFileSync(join(root, 'codex/hooks.toml'), 'utf8')) as {
  hooks: Record<string, { hooks: { command: string }[] }[]>
}

const marker = '<!-- agent-harness:session-start -->'
const delivered = JSON.stringify({ type: 'response_item', payload: { content: [{ text: `${marker}\n\nrules` }] } })
const compacted = JSON.stringify({ type: 'compacted', payload: { message: 'summary' } })

const home = realpathSync(mkdtempSync(join(tmpdir(), 'main-session-hook-test-')))
const repo = join(home, 'dev/work/repo')
const transcript = join(home, 'rollout.jsonl')

const startup = {
  session_id: '00000000-0000-4000-8000-000000000001',
  transcript_path: transcript,
  cwd: repo,
  hook_event_name: 'SessionStart',
  model: 'gpt-5',
  permission_mode: 'default',
  source: 'startup',
}

function put(path: string, text: string) {
  mkdirSync(dirname(join(home, path)), { recursive: true })
  writeFileSync(join(home, path), text)
}

beforeEach(() => {
  rmSync(home, { recursive: true, force: true })
  mkdirSync(repo, { recursive: true })
  expect(Bun.spawnSync(['git', 'init', '-q', repo]).exitCode).toBe(0)
})

afterAll(() => rmSync(home, { recursive: true, force: true }))

function run(input: string, { child = '', agentId = '' } = {}) {
  const sessionHooks = hooks.SessionStart?.flatMap((group) => group.hooks) ?? []
  expect(sessionHooks.map((hook) => hook.command)).toEqual(['codex/hooks/main-session.sh'])
  const result = Bun.spawnSync([join(root, sessionHooks[0]!.command)], {
    cwd: '/tmp',
    env: { ...process.env, HOME: home, AGENT_HARNESS_CHILD: child, PASEO_AGENT_ID: agentId },
    stdin: Buffer.from(input),
  })
  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: '' })
  return result.stdout.toString()
}

const start = (input = {}, env = {}) => run(JSON.stringify({ ...startup, ...input }), env)

function expectTexts(stdout: string, texts: string[]) {
  expect(JSON.parse(stdout)).toEqual({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: [marker, ...texts].join('\n\n') },
  })
}

test.each(['startup', 'resume', 'clear', 'compact', 'fork'])('root %s without earlier rules receives the canonical role', (source) => {
  expectTexts(start({ source }), [role])
})

test.each(['1', 'service'])('a marked child (%s) receives the folder files without the role', (child) => {
  expect(start({}, { child })).toBe('')
  put('dev/CLAUDE.md', 'profile\n')
  expectTexts(start({}, { child }), ['profile'])
})

test('a Paseo session also receives the Paseo rules, and a marked child in Paseo only them', () => {
  expect(paseo).not.toBe('')
  expectTexts(start({}, { agentId: 'agent-1' }), [role, paseo])
  expectTexts(start({}, { agentId: 'agent-1', child: '1' }), [paseo])
})

test('files above the Git root come from the outermost folder to the nearest, without the home folder and the repository', () => {
  for (const path of ['CLAUDE.md', 'AGENTS.md', 'dev/work/repo/CLAUDE.md', 'dev/work/repo/AGENTS.md', 'dev/work/repo/src/AGENTS.md']) put(path, `not ${path}\n`)
  const files = ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/AGENTS.md']
  const above = ['dev', 'dev/work'].flatMap((folder) => files.map((file) => `${folder}/${file}`))
  for (const path of above) put(path, `${path}\n`)
  expectTexts(start({ cwd: join(repo, 'src') }), [role, ...above])
})

test('a file repeated through a link or a copy is included once, at its outermost place', () => {
  put('shared.md', 'profile\n')
  symlinkSync(join(home, 'shared.md'), join(home, 'dev/CLAUDE.md'))
  put('dev/work/CLAUDE.md', 'work\n')
  put('dev/work/AGENTS.md', 'profile\n')
  expectTexts(start(), [role, 'profile', 'work'])
})

test('outside a Git repository the working directory takes the place of its root', () => {
  put('dev/CLAUDE.md', 'profile\n')
  put('dev/notes/CLAUDE.md', 'own\n')
  expectTexts(start({ cwd: join(home, 'dev/notes') }), [role, 'profile'])
})

test.each(['resume', 'fork', 'compact'])('%s adds nothing while the delivered rules are still in the history', (source) => {
  writeFileSync(transcript, `${compacted}\n${delivered}\n{"type":"event_msg"}\n`)
  expect(start({ source })).toBe('')
})

test.each(['resume', 'fork', 'compact'])('%s adds the rules again when a compaction came after them', (source) => {
  writeFileSync(transcript, `${delivered}\n${compacted}\n{"type":"event_msg"}\n`)
  expectTexts(start({ source }), [role])
})

test.each(['startup', 'clear'])('%s adds the rules whatever the history holds', (source) => {
  writeFileSync(transcript, `${delivered}\n`)
  expectTexts(start({ source }), [role])
})

test('a session that only read a transcript with the marker still receives the rules', () => {
  writeFileSync(transcript, `${JSON.stringify({ type: 'response_item', payload: { output: delivered } })}\n`)
  expectTexts(start({ source: 'resume' }), [role])
})

test.each(['resume', 'fork', 'compact'])('%s in Paseo adds only the missing Paseo rules, once, until a compaction', (source) => {
  put('dev/CLAUDE.md', 'profile\n')
  const inPaseo = { agentId: 'agent-1' }
  const record = (stdout: string) => {
    const text = JSON.parse(stdout).hookSpecificOutput.additionalContext
    return `${JSON.stringify({ type: 'response_item', payload: { content: [{ text }] } })}\n`
  }
  writeFileSync(transcript, record(start()))
  expect(start({ source })).toBe('')

  const added = start({ source }, inPaseo)
  expectTexts(added, [paseo])
  appendFileSync(transcript, record(added))
  expect(start({ source }, inPaseo)).toBe('')

  appendFileSync(transcript, `${compacted}\n`)
  const again = start({ source }, inPaseo)
  expectTexts(again, [role, paseo, 'profile'])
  appendFileSync(transcript, record(again))
  expect(start({ source }, inPaseo)).toBe('')
})

test.skipIf(process.getuid?.() === 0)('an unreadable file is skipped', () => {
  put('dev/CLAUDE.md', 'secret\n')
  chmodSync(join(home, 'dev/CLAUDE.md'), 0o000)
  put('dev/work/CLAUDE.md', 'work\n')
  expectTexts(start(), [role, 'work'])
})

test('a natively spawned child receives nothing', () => {
  expect(run(JSON.stringify({
    ...startup,
    hook_event_name: 'SubagentStart',
    agent_id: 'executor',
    agent_type: 'worker',
    turn_id: 'turn',
  }))).toBe('')
})

test.each(['', '{', '{}', JSON.stringify({ ...startup, source: 'unexpected' })])(
  'invalid or unsupported input receives nothing (%s)',
  (input) => expect(run(input, { agentId: 'agent-1' })).toBe(''),
)
