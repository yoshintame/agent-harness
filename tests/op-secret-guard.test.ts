import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const script = join(import.meta.dir, '../shared/hooks/op-secret-guard.sh')
const jq = Bun.which('jq')

let tmp: string
let home: string
let work: string

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'op-secret-guard-test-'))
  home = join(tmp, 'home')
  work = join(tmp, 'work')
  mkdirSync(home)
  mkdirSync(work)
  execFileSync('mkfifo', [join(work, 'env.fifo'), join(home, '.env.fifo')])
  writeFileSync(join(work, 'plain.txt'), 'x\n')
})

afterAll(() => {
  rmSync(tmp, { force: true, recursive: true })
})

type Shape = 'claude' | 'codex'

function payload(shape: Shape, tool: string, input: Record<string, string>) {
  const common = { session_id: 's', cwd: work, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input }
  return shape === 'codex' ? { ...common, turn_id: 't', tool_use_id: 'u' } : common
}

async function decision(body: object) {
  if (!jq) throw new Error('jq not found on PATH')
  const child = Bun.spawn(['bash', '-c', 'printf %s "$1" | bash "$2" 2>&1 | cat', '_', JSON.stringify(body), script], {
    env: { HOME: home, PATH: `${dirname(jq)}:/usr/bin:/bin` },
    stdout: 'pipe',
  })
  const [out, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
  expect(exitCode).toBe(0)
  return out.trim() ? JSON.parse(out).hookSpecificOutput.permissionDecision : 'allow'
}

const bash = (command: string): [string, string, Record<string, string>] => ['Bash', command, { command }]

const denied: [string, string, Record<string, string>][] = [
  ['Read', 'Read of a FIFO by absolute path', { file_path: '@WORK@/env.fifo' }],
  ['Read', 'Read of a FIFO by ~ path', { file_path: '~/.env.fifo' }],
  ['Grep', 'Grep on a FIFO', { pattern: 'KEY', path: '@WORK@/env.fifo' }],
  ['Grep', 'Grep on a FIFO by relative path', { pattern: 'KEY', path: 'env.fifo' }],
  bash('cat @WORK@/env.fifo'),
  bash('cat env.fifo'),
  bash('cat ~/.env.fifo'),
  bash('cat $HOME/.env.fifo'),
  bash('cat "${HOME}/.env.fifo"'),
  bash('sort <env.fifo'),
  bash('echo start\ncat env.fifo'),
  bash('op read op://vault/item/field'),
  bash('cd /tmp && op read op://vault/item/field'),
  bash('token=$(op read op://vault/item/field)'),
  bash('if true; then op read op://vault/item/field; fi'),
  bash('op inject -i template.env'),
  bash('op item get login --format json'),
  bash('OP_FORMAT=json op item get login'),
  bash('op item get login --reveal'),
  bash('echo x | op document get doc'),
]

const allowed: [string, string, Record<string, string>][] = [
  ['Read', 'Read of a regular file', { file_path: '@WORK@/plain.txt' }],
  ['Grep', 'Grep in a directory', { pattern: 'x', path: '@WORK@' }],
  bash('echo x > /dev/stderr'),
  bash('echo x | tee /dev/stderr'),
  bash('jq . /dev/stdin'),
  bash('git commit -m "guard: block op read and op inject"'),
  bash('ls -la'),
  bash('op item list'),
  bash('op inject -i template.env -o out.env'),
  bash('cat plain.txt'),
]

const fill = (input: Record<string, string>) =>
  Object.fromEntries(Object.entries(input).map(([key, value]) => [key, value.replaceAll('@WORK@', work)]))

for (const shape of ['claude', 'codex'] as const) {
  describe(`${shape} payload`, () => {
    test.each(denied)('denies %s: %s', async (tool, _name, input) => {
      expect(await decision(payload(shape, tool, fill(input)))).toBe('deny')
    })
    test.each(allowed)('allows %s: %s', async (tool, _name, input) => {
      expect(await decision(payload(shape, tool, fill(input)))).toBe('allow')
    })
  })
}
