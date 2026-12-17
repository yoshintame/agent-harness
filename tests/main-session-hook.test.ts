import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const role = readFileSync(join(root, 'shared/prompts/main-session.md'), 'utf8')
const { hooks } = Bun.TOML.parse(readFileSync(join(root, 'codex/hooks.toml'), 'utf8')) as {
  hooks: Record<string, { hooks: { command: string }[] }[]>
}

const startup = {
  session_id: '00000000-0000-4000-8000-000000000001',
  transcript_path: '/tmp/codex/sessions/rollout.jsonl',
  cwd: '/tmp/worktree',
  hook_event_name: 'SessionStart',
  model: 'gpt-5',
  permission_mode: 'default',
  source: 'startup',
}

function run(input: string, child = '') {
  const sessionHooks = hooks.SessionStart?.flatMap((group) => group.hooks) ?? []
  expect(sessionHooks.map((hook) => hook.command)).toEqual(['codex/hooks/main-session.sh'])
  const command = join(root, sessionHooks[0]!.command)
  const result = Bun.spawnSync([command], {
    cwd: '/tmp',
    env: { ...process.env, AGENT_HARNESS_CHILD: child },
    stdin: Buffer.from(input),
  })
  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: '' })
  return result.stdout.toString()
}

test.each(['startup', 'resume', 'clear', 'compact', 'fork'])('root %s receives the canonical role', (source) => {
  expect(JSON.parse(run(JSON.stringify({ ...startup, source })))).toEqual({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: role },
  })
})

test.each(['1', 'service'])('a marked child (%s) receives no role', (child) => {
  expect(run(JSON.stringify(startup), child)).toBe('')
})

test('a natively spawned child receives no role', () => {
  const { source: _source, ...rest } = startup
  expect(run(JSON.stringify({
    ...rest,
    hook_event_name: 'SubagentStart',
    agent_id: 'executor',
    agent_type: 'worker',
    turn_id: 'turn',
  }))).toBe('')
})

test.each(['', '{', '{}', JSON.stringify({ ...startup, source: 'unexpected' })])(
  'invalid or unsupported input receives no role (%s)',
  (input) => expect(run(input)).toBe(''),
)
