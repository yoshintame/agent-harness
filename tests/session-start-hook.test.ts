import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const paseo = readFileSync(join(root, 'shared/prompts/paseo.md'), 'utf8')
const tmp = mkdtempSync(join(tmpdir(), 'session-start-hook-test-'))
const linked = join(tmp, 'session-start.sh')
symlinkSync(join(root, 'claude/hooks/session-start.sh'), linked)

afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const inPaseo = { PASEO_AGENT_ID: 'agent-1', AGENT_HARNESS_CHILD: '' }

function run(env: typeof inPaseo, input = {}) {
  const result = Bun.spawnSync([linked], {
    env: { ...process.env, ...env, HOME: tmp, WT_HOOK_LOG: '0' },
    stdin: Buffer.from(JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'session', cwd: tmp, ...input })),
  })
  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: '' })
  return result.stdout.toString()
}

function transcript(name: string, additionalContext: string) {
  const path = join(tmp, `${name}.jsonl`)
  const attachment = { type: 'hook_additional_context', content: [additionalContext], hookEvent: 'SessionStart' }
  writeFileSync(path, `${JSON.stringify({ type: 'user' })}\n${JSON.stringify({ type: 'attachment', attachment })}\n`)
  return path
}

const withRules = transcript('with-rules', paseo)
const withoutRules = transcript('without-rules', 'other')
const missing = join(tmp, 'missing.jsonl')

test.each([
  ['startup', withRules],
  ['clear', withRules],
  ['compact', withRules],
  ['resume', withoutRules],
  ['resume', missing],
  ['fork', withoutRules],
  ['fork', missing],
])('a Claude session in Paseo receives the Paseo rules on %s with %s', (source, transcript_path) => {
  expect(JSON.parse(run(inPaseo, { source, transcript_path }))).toEqual({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: paseo },
  })
})

test.each(['resume', 'fork'])('%s adds nothing while the transcript holds the Paseo rules', (source) => {
  expect(run(inPaseo, { source, transcript_path: withRules })).toBe('')
})

test.each([
  ['outside Paseo', { PASEO_AGENT_ID: '', AGENT_HARNESS_CHILD: '' }],
  ['marked as a harness child', { PASEO_AGENT_ID: 'agent-1', AGENT_HARNESS_CHILD: '1' }],
])('a Claude session %s receives nothing', (_name, env) => {
  expect(run(env)).toBe('')
})
