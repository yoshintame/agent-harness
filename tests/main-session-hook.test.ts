import { afterAll, beforeEach, expect, test } from 'bun:test'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'

const root = join(import.meta.dir, '..')
const read = (path: string) => readFileSync(join(root, path), 'utf8').trimEnd()
const layer = (name: string) => ({ name, text: read(`shared/prompts/${name}.md`) })
const role = layer('roles/main')
const paseo = layer('env/paseo')
const { hooks } = Bun.TOML.parse(readFileSync(join(root, 'codex/hooks.toml'), 'utf8')) as {
  hooks: Record<string, { hooks: { command: string }[] }[]>
}

const delivered = JSON.stringify({ type: 'response_item', payload: { content: [{ text: `${mark('roles/main')}\n\nrules` }] } })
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

function mark(name: string) {
  return `<!-- agent-harness:${name} -->`
}

function above(path: string, text = path) {
  return { name: join(home, path), text }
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

function git(...args: string[]) {
  const { exitCode, stderr } = Bun.spawnSync(['git', '-C', repo, ...args], { stderr: 'pipe' })
  expect({ args, exitCode, stderr: exitCode ? stderr.toString() : '' }).toEqual({ args, exitCode: 0, stderr: '' })
}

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

function expectTexts(stdout: string, layers: { name: string; text: string }[]) {
  const additionalContext = layers.map(({ name, text }) => `${mark(name)}\n\n${text}`).join('\n\n')
  expect(JSON.parse(stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } })
}

function record(stdout: string) {
  const text = JSON.parse(stdout).hookSpecificOutput.additionalContext
  return `${JSON.stringify({ type: 'response_item', payload: { content: [{ text }] } })}\n`
}

test.each(['startup', 'resume', 'clear', 'compact', 'fork'])('root %s without earlier rules receives the canonical role', (source) => {
  expectTexts(start({ source }), [role])
})

test.each(['executor', 'reviewer'])('a child marked %s receives its own role', (child) => {
  expectTexts(start({}, { child }), [layer(`roles/${child}`)])
})

test('a service session marked 1 receives the folder files and the Paseo rules without a role', () => {
  expect(start({}, { child: '1' })).toBe('')
  put('dev/CLAUDE.md', 'profile\n')
  expectTexts(start({}, { child: '1', agentId: 'agent-1' }), [paseo, above('dev/CLAUDE.md', 'profile')])
})

test('a Paseo session also receives the Paseo rules', () => {
  expect(paseo.text).not.toBe('')
  expectTexts(start({}, { agentId: 'agent-1' }), [role, paseo])
})

test('a repository of a sphere receives its text between the role and the Paseo rules', () => {
  git('remote', 'add', 'origin', 'git@github.com:alpha/app.git')
  put('.config/agent-harness/projects/a-app.toml', 'remote = "github.com/alpha/app"\n')
  put('.config/agent-harness/projects/b-alpha.toml', 'remote = "github.com/alpha/*"\nsphere = "private"\n')
  expectTexts(start({}, { agentId: 'agent-1' }), [role, paseo])
  put('.config/agent-harness/spheres/private.md', 'private rules\n')
  expectTexts(start({}, { agentId: 'agent-1' }), [role, { name: 'spheres/private', text: 'private rules' }, paseo])
  git('remote', 'set-url', 'origin', 'https://github.com/beta/app')
  expectTexts(start(), [role])
})

test('.agents/project.toml of the main clone names the sphere for its worktrees and wins over the personal rules', () => {
  git('remote', 'add', 'origin', 'https://github.com/alpha/app.git')
  put('.config/agent-harness/projects/alpha.toml', 'remote = "github.com/alpha/*"\nsphere = "private"\n')
  put('.config/agent-harness/spheres/private.md', 'private rules\n')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'init')
  const worktree = join(home, 'trees/app')
  git('worktree', 'add', '-q', worktree)
  expectTexts(start({ cwd: worktree }), [role, { name: 'spheres/private', text: 'private rules' }])
  put('dev/work/repo/.agents/project.toml', 'sphere = "personal"\n')
  expectTexts(start({ cwd: worktree }), [role, layer('spheres/personal')])
})

test('a missing folder, a broken rules file and a sphere name with a path still leave the role', () => {
  expectTexts(start({ cwd: join(home, 'gone') }), [role])
  git('remote', 'add', 'origin', 'https://github.com/alpha/app')
  put('.config/agent-harness/projects/broken.toml', 'remote = \n')
  put('.config/agent-harness/projects/path.toml', 'remote = "github.com/alpha/*"\nsphere = "../roles/reviewer"\n')
  expectTexts(start(), [role])
})

test('files above the Git root come from the outermost folder to the nearest, without the home folder and the repository', () => {
  for (const path of ['CLAUDE.md', 'AGENTS.md', 'dev/work/repo/CLAUDE.md', 'dev/work/repo/AGENTS.md', 'dev/work/repo/src/AGENTS.md']) put(path, `not ${path}\n`)
  const files = ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/AGENTS.md']
  const paths = ['dev', 'dev/work'].flatMap((folder) => files.map((file) => `${folder}/${file}`))
  for (const path of paths) put(path, `${path}\n`)
  expectTexts(start({ cwd: join(repo, 'src') }), [role, ...paths.map((path) => above(path))])
})

test('a file repeated through a link or a copy is included once, at its outermost place', () => {
  put('shared.md', 'profile\n')
  symlinkSync(join(home, 'shared.md'), join(home, 'dev/CLAUDE.md'))
  put('dev/work/CLAUDE.md', 'work\n')
  put('dev/work/AGENTS.md', 'profile\n')
  expectTexts(start(), [role, above('dev/CLAUDE.md', 'profile'), above('dev/work/CLAUDE.md', 'work')])
})

test('outside a Git repository the working directory takes the place of its root', () => {
  put('dev/CLAUDE.md', 'profile\n')
  put('dev/notes/CLAUDE.md', 'own\n')
  expectTexts(start({ cwd: join(home, 'dev/notes') }), [role, above('dev/CLAUDE.md', 'profile')])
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

test.each(['.jsonl', '.jsonl.zst'])('a fork looks for the rules in the part of the parent rollout it was made from (%s)', (extension) => {
  const sessions = join(home, '.codex/sessions/2027/01')
  const meta = (ordinal: number, parent?: string) => JSON.stringify({ ordinal, type: 'session_meta', payload: { forked_from_id: parent } })
  const parent = [meta(0), record(start()).trimEnd(), '{"ordinal":2}', compacted].join('\n')
  const fork = (ordinal: number) => {
    const path = join(sessions, '02/rollout-2027-01-02-child.jsonl')
    put(relative(home, path), `${meta(ordinal, 'parent')}\n`)
    return start({ source: 'fork', transcript_path: path })
  }
  expectTexts(fork(3), [role])
  put(relative(home, join(sessions, `01/rollout-2027-01-01-parent${extension}`)), '')
  writeFileSync(join(sessions, `01/rollout-2027-01-01-parent${extension}`), extension.endsWith('.zst') ? Bun.zstdCompressSync(parent) : parent)
  expect(fork(3)).toBe('')
  expectTexts(fork(1), [role])
  expectTexts(fork(4), [role])
})

test('a session that only read a transcript with the marker still receives the rules', () => {
  writeFileSync(transcript, `${JSON.stringify({ type: 'response_item', payload: { output: delivered } })}\n`)
  expectTexts(start({ source: 'resume' }), [role])
})

test.each(['resume', 'fork', 'compact'])('%s in Paseo adds only the missing Paseo rules, once, until a compaction', (source) => {
  put('dev/CLAUDE.md', 'profile\n')
  const inPaseo = { agentId: 'agent-1' }
  writeFileSync(transcript, record(start()))
  expect(start({ source })).toBe('')

  const added = start({ source }, inPaseo)
  expectTexts(added, [paseo])
  appendFileSync(transcript, record(added))
  expect(start({ source }, inPaseo)).toBe('')

  appendFileSync(transcript, `${compacted}\n`)
  const again = start({ source }, inPaseo)
  expectTexts(again, [role, paseo, above('dev/CLAUDE.md', 'profile')])
  appendFileSync(transcript, record(again))
  expect(start({ source }, inPaseo)).toBe('')
})

test.skipIf(process.getuid?.() === 0)('an unreadable file is skipped', () => {
  put('dev/CLAUDE.md', 'secret\n')
  chmodSync(join(home, 'dev/CLAUDE.md'), 0o000)
  put('dev/work/CLAUDE.md', 'work\n')
  expectTexts(start(), [role, above('dev/work/CLAUDE.md', 'work')])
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
