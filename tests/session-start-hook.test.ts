import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const root = join(import.meta.dir, '..')
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'session-start-hook-test-')))
const linked = join(tmp, 'session-start.sh')
const repo = join(tmp, 'dev/repo')
symlinkSync(join(root, 'claude/hooks/session-start.sh'), linked)
mkdirSync(repo, { recursive: true })
put('.config/agent-harness/projects/alpha.toml', 'remote = "github.com/alpha/*"\nsphere = "private"\n')
put('.config/agent-harness/spheres/private.md', 'private rules\n')
put('dev/CLAUDE.md', 'read by Claude itself\n')
Bun.spawnSync(['git', 'init', '-q', repo])
Bun.spawnSync(['git', '-C', repo, 'remote', 'add', 'origin', 'https://github.com/alpha/app.git'])

afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const paseo = `<!-- agent-harness:env/paseo -->\n\n${readFileSync(join(root, 'shared/prompts/env/paseo.md'), 'utf8').trimEnd()}`
const sphere = '<!-- agent-harness:spheres/private -->\n\nprivate rules'
const outside = { PASEO_AGENT_ID: '', AGENT_HARNESS_CHILD: '' }
const inPaseo = { PASEO_AGENT_ID: 'agent-1', AGENT_HARNESS_CHILD: '' }

function put(path: string, text: string) {
  mkdirSync(dirname(join(tmp, path)), { recursive: true })
  writeFileSync(join(tmp, path), text)
}

function run(env: typeof inPaseo, input = {}) {
  const result = Bun.spawnSync([linked], {
    env: { ...process.env, ...env, HOME: tmp, WT_HOOK_LOG: '0' },
    stdin: Buffer.from(JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'session', cwd: tmp, ...input })),
  })
  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: '' })
  return result.stdout.toString()
}

function expectContext(stdout: string, additionalContext: string, hookEventName = 'SessionStart') {
  expect(JSON.parse(stdout)).toEqual({ hookSpecificOutput: { hookEventName, additionalContext } })
}

function transcript(name: string, ...lines: object[]) {
  const path = join(tmp, `${name}.jsonl`)
  writeFileSync(path, [{ type: 'user' }, ...lines].map((line) => `${JSON.stringify(line)}\n`).join(''))
  return path
}

const delivery = (additionalContext: string) => ({
  type: 'attachment',
  attachment: { type: 'hook_additional_context', content: [additionalContext], hookEvent: 'SessionStart' },
})
const boundary = { type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' }

const withRules = transcript('with-rules', delivery(paseo))
const withoutRules = transcript('without-rules', delivery('other'))
const compacted = transcript('compacted', delivery(paseo), boundary)
const missing = join(tmp, 'missing.jsonl')

test.each([
  ['startup', withRules],
  ['clear', withRules],
  ['compact', withRules],
  ['resume', withoutRules],
  ['resume', compacted],
  ['resume', missing],
  ['fork', withoutRules],
])('a Claude session in Paseo receives the Paseo rules on %s with %s', (source, transcript_path) => {
  expectContext(run(inPaseo, { source, transcript_path }), paseo)
})

test.each([
  ['resume', withRules],
  ['fork', withRules],
  ['fork', missing],
])('%s with %s adds nothing: the history holds the Paseo rules, or a fork has no transcript yet', (source, transcript_path) => {
  expect(run(inPaseo, { source, transcript_path })).toBe('')
})

test('a session of a sphere receives its text without the role and the folder files, which Claude gets by itself', () => {
  expectContext(run(outside, { cwd: repo }), sphere)
  expectContext(run(inPaseo, { cwd: repo }), `${sphere}\n\n${paseo}`)
  expectContext(run({ PASEO_AGENT_ID: 'agent-1', AGENT_HARNESS_CHILD: 'reviewer' }, { cwd: repo }), sphere)
})

test('resume in Paseo adds only the Paseo rules to a session that has the sphere text', () => {
  expectContext(run(inPaseo, { cwd: repo, source: 'resume', transcript_path: transcript('imported', delivery(sphere)) }), paseo)
})

test('a subagent receives only the sphere text, at its start and after its own compaction', () => {
  const agent = { agent_id: 'agent', agent_type: 'general-purpose', cwd: repo, transcript_path: transcript('parent', delivery(sphere)) }
  expectContext(run(inPaseo, { ...agent, hook_event_name: 'SubagentStart', source: undefined }), sphere, 'SubagentStart')
  expectContext(run(inPaseo, { ...agent, source: 'compact' }), sphere)
  expect(run(inPaseo, { ...agent, cwd: tmp, hook_event_name: 'SubagentStart', source: undefined })).toBe('')
})

test.each([
  ['outside Paseo', outside],
  ['marked as a harness child', { PASEO_AGENT_ID: 'agent-1', AGENT_HARNESS_CHILD: '1' }],
])('a Claude session %s and without a sphere receives nothing', (_name, env) => {
  expect(run(env)).toBe('')
})
