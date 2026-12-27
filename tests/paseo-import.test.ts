import { afterAll, beforeEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scripts = join(import.meta.dir, '../.apm/skills/paseo-import/scripts')
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'paseo-import-test-')))
const AGENT = '190c8507-d000-4b40-87c0-7a7a840cfaa9'
const JSON_OUTPUT = `{\n  "agentId": "${AGENT}",\n  "status": "created"\n}\n`
const CODEX = { CODEX_SESSION_ID: 'thread-1' }
const CLAUDE = { CLAUDE_CODE_SESSION_ID: 'session-1' }
let root: string
let cases = 0

const FAKE_PASEO = `#!/bin/sh
echo "$*" >> "$FAKE_ROOT/calls"
if [ "$1" = agent ]; then
  [ -z "$FAKE_MODE_ERROR" ] || { echo "$FAKE_MODE_ERROR" >&2; exit 1; }
  exit 0
fi
[ -z "$FAKE_IMPORT_ERROR" ] || { echo "$FAKE_IMPORT_ERROR" >&2; exit 1; }
cat "$FAKE_ROOT/output"
`

beforeEach(() => {
  root = join(tmp, String(cases++))
  mkdirSync(join(root, 'bin'), { recursive: true })
  writeFileSync(join(root, 'bin/paseo'), FAKE_PASEO)
  chmodSync(join(root, 'bin/paseo'), 0o755)
  writeFileSync(join(root, 'output'), JSON_OUTPUT)
})
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

function run(script: string, args: string[], env: Record<string, string>) {
  const result = Bun.spawnSync([process.execPath, join(scripts, script), ...args], {
    cwd: root,
    env: { PATH: `${join(root, 'bin')}:/usr/sbin:/usr/bin:/bin`, HOME: root, FAKE_ROOT: root, PASEO_IMPORT_LOG: join(root, 'log'), ...env },
  })
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

const direct = (args: string[], env: Record<string, string>) => run('import-current-session.ts', args, env)
const calls = () => (existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').trim().split('\n') : [])
const imported = (rest = '') => `import thread-1 --provider codex --cwd ${root}${rest}`

test('a Codex import sets auto-review on the imported agent', () => {
  expect(direct([], CODEX)).toEqual({ code: 0, stdout: JSON_OUTPUT, stderr: '' })
  expect(calls()).toEqual([imported(' --json'), `agent mode ${AGENT} auto-review`])
})

test('a Claude import runs the import alone', () => {
  expect(direct([], CLAUDE)).toEqual({ code: 0, stdout: JSON_OUTPUT, stderr: '' })
  expect(calls()).toEqual([`import session-1 --provider claude --cwd ${root}`])
})

test.each([
  [['-q'], `${AGENT}\n`],
  [['--json'], JSON_OUTPUT],
  [['-o', 'yaml'], `agentId: ${AGENT}\nstatus: created\n`],
])('the output format chosen with %p is kept', (flags, output) => {
  writeFileSync(join(root, 'output'), output)
  expect(direct(flags, CODEX)).toEqual({ code: 0, stdout: output, stderr: '' })
  expect(calls()).toEqual([imported(` ${flags.join(' ')}`), `agent mode ${AGENT} auto-review`])
})

test('the mode goes to the daemon the import was sent to', () => {
  expect(direct(['--host', '127.0.0.1:7000', '--label', 'a=b'], CODEX).code).toBe(0)
  expect(calls()).toEqual([imported(' --host 127.0.0.1:7000 --label a=b --json'), `agent mode ${AGENT} auto-review --host 127.0.0.1:7000`])
})

test('a mode failure keeps the import successful and names the command to run', () => {
  const result = direct([], { ...CODEX, FAKE_MODE_ERROR: 'mode refused' })
  expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 0, stdout: JSON_OUTPUT })
  expect(result.stderr).toContain(`imported agent ${AGENT}, but setting its mode failed`)
  expect(result.stderr).toContain('mode refused')
  expect(result.stderr).toEndWith(`\nRun: paseo agent mode ${AGENT} auto-review\n`)
  expect(calls()).toHaveLength(2)
})

test('a failed import sets no mode', () => {
  expect(direct([], { ...CODEX, FAKE_IMPORT_ERROR: 'already imported' })).toEqual({ code: 1, stdout: '', stderr: 'already imported\n' })
  expect(calls()).toEqual([imported(' --json')])
})

test('a dry run prints both commands and runs nothing', () => {
  expect(direct(['--dry-run'], CODEX)).toEqual({ code: 0, stdout: `paseo ${imported(' --json')}\npaseo agent mode <agent-id> auto-review\n`, stderr: '' })
  expect(calls()).toEqual([])
})

test.each([
  ['', false],
  ['mode refused', true],
])('the deferred import sets the mode, and with mode error %p logs a warning: %p', (modeError, warned) => {
  const args = [join(root, 'absent.lock'), 'wait', '-', '--', 'import', 'thread-1', '--provider', 'codex', '--cwd', root]
  expect(run('deferred-import.ts', args, { FAKE_MODE_ERROR: modeError })).toEqual({ code: 0, stdout: '', stderr: '' })
  expect(calls()).toEqual([imported(' --json'), `agent mode ${AGENT} auto-review`])
  const log = readFileSync(join(root, 'log'), 'utf8')
  expect(log).toContain('import ok')
  expect(log.includes(`Run: paseo agent mode ${AGENT} auto-review`)).toBe(warned)
})
