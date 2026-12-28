import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const paseo = readFileSync(join(root, 'shared/prompts/paseo.md'), 'utf8')
const tmp = mkdtempSync(join(tmpdir(), 'session-start-hook-test-'))
const linked = join(tmp, 'session-start.sh')
symlinkSync(join(root, 'claude/hooks/session-start.sh'), linked)

afterAll(() => rmSync(tmp, { recursive: true, force: true }))

function run(env: { PASEO_AGENT_ID: string; AGENT_HARNESS_CHILD: string }) {
  const result = Bun.spawnSync([linked], {
    env: { ...process.env, ...env, HOME: tmp, WT_HOOK_LOG: '0' },
    stdin: Buffer.from(JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'session', cwd: tmp })),
  })
  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: '' })
  return result.stdout.toString()
}

test('a Claude session in Paseo receives the Paseo rules', () => {
  expect(JSON.parse(run({ PASEO_AGENT_ID: 'agent-1', AGENT_HARNESS_CHILD: '' }))).toEqual({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: paseo },
  })
})

test.each([
  ['outside Paseo', { PASEO_AGENT_ID: '', AGENT_HARNESS_CHILD: '' }],
  ['marked as a harness child', { PASEO_AGENT_ID: 'agent-1', AGENT_HARNESS_CHILD: '1' }],
])('a Claude session %s receives nothing', (_name, env) => {
  expect(run(env)).toBe('')
})
