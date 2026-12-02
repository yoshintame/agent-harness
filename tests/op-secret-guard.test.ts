import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = join(import.meta.dir, '../shared/hooks/op-secret-guard.sh')
const systemBash = '/bin/bash'
const modernBash = ['/run/current-system/sw/bin/bash', Bun.which('bash')].find(
  (path): path is string => !!path && path !== systemBash && existsSync(path),
)
const withRealPipes =
  '{ { printf %s "$1" | "$2" "$3" 2>&1 1>&3 3>&-; echo "${PIPESTATUS[1]}" > "$4"; } | cat >&2; } 3>&1 | cat; exit "$(cat "$4")"'

let tmp: string
let home: string
let work: string
let bin: string

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'op-secret-guard-test-'))
  home = join(tmp, 'home')
  work = join(tmp, 'work')
  bin = join(tmp, 'bin')
  for (const dir of [home, work, bin]) mkdirSync(dir)
  execFileSync('mkfifo', [join(work, 'env.fifo'), join(work, '-env.fifo'), join(home, '.env.fifo')])
  writeFileSync(join(work, 'plain.txt'), 'x\n')
  const jq = Bun.which('jq')
  if (!jq) throw new Error('jq not found on PATH')
  symlinkSync(jq, join(bin, 'jq'))
})

afterAll(() => {
  rmSync(tmp, { force: true, recursive: true })
})

test('runs under macOS bash 3.2 and a modern bash', () => {
  expect(execFileSync(systemBash, ['-c', 'echo $BASH_VERSION']).toString()).toStartWith('3.2')
  expect(modernBash).toBeDefined()
  expect(execFileSync(modernBash as string, ['-c', 'echo $BASH_VERSION']).toString()).not.toStartWith('3.')
})

type Shape = 'claude' | 'codex'

function payload(shape: Shape, tool: string, input: Record<string, string>) {
  const common = { session_id: 's', cwd: work, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input }
  return shape === 'codex' ? { ...common, turn_id: 't', tool_use_id: 'u' } : common
}

async function decision(bash: string, body: object) {
  const status = join(tmp, `status-${crypto.randomUUID()}`)
  const child = Bun.spawn([modernBash as string, '-c', withRealPipes, '_', JSON.stringify(body), bash, script, status], {
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect({ exitCode, err }).toEqual({ exitCode: 0, err: '' })
  return out.trim() ? JSON.parse(out).hookSpecificOutput.permissionDecision : 'allow'
}

type Case = [string, string, Record<string, string>]

const bash = (command: string): Case => ['Bash', command, { command }]

const denied: Case[] = [
  ['Read', 'Read of a FIFO by absolute path', { file_path: '@WORK@/env.fifo' }],
  ['Read', 'Read of a FIFO by ~ path', { file_path: '~/.env.fifo' }],
  ['Read', 'Read of a FIFO through /dev/..', { file_path: '/dev/..@WORK@/env.fifo' }],
  ['Grep', 'Grep on a FIFO', { pattern: 'KEY', path: '@WORK@/env.fifo' }],
  ['Grep', 'Grep on a FIFO by relative path', { pattern: 'KEY', path: 'env.fifo' }],
  bash('cat @WORK@/env.fifo'),
  bash('cat env.fifo'),
  bash('cat ~/.env.fifo'),
  bash('cat $HOME/.env.fifo'),
  bash('cat "${HOME}/.env.fifo"'),
  bash("cat 'env.fifo'"),
  bash('cat "$HOME"/.env.fifo'),
  bash('cat ~/".env.fifo"'),
  bash("cat 'env'.fifo"),
  bash('cat "env".fifo'),
  bash('cat env\\.fifo'),
  bash('cat ../work/"env.fifo"'),
  bash('sort <env.fifo'),
  bash('cat<env.fifo'),
  bash('cat env.fifo;'),
  bash('cat -- -env.fifo'),
  bash('cat env.fifo|head'),
  bash('cat env.fifo&& true'),
  bash('echo $(cat env.fifo)'),
  bash('echo `cat env.fifo`'),
  bash('diff <(cat env.fifo) plain.txt'),
  bash('cat /dev/..@WORK@/env.fifo'),
  bash('echo start\ncat env.fifo'),
  bash('echo start\n\n   \ncat env.fifo'),
  bash('op read op://vault/item/field'),
  bash('cd /tmp && op read op://vault/item/field'),
  bash('token=$(op read op://vault/item/field)'),
  bash('token=`op read op://vault/item/field`'),
  bash('if true; then op read op://vault/item/field; fi'),
  bash('if op read op://v/i/f; then echo y; fi'),
  bash('if false; then :; elif op read op://v/i/f; then :; fi'),
  bash('while op read op://v/i/f; do break; done'),
  bash('until op read op://v/i/f; do break; done'),
  bash('{ op read op://v/i/f; }'),
  bash('! op read op://v/i/f'),
  bash('sudo op read op://v/i/f'),
  bash('sudo -u root op read op://v/i/f'),
  bash('env op read op://v/i/f'),
  bash('env op inject -i template.env'),
  bash('env FOO=1 op read op://v/i/f'),
  bash('command op read op://v/i/f'),
  bash('exec op read op://v/i/f'),
  bash('time op read op://v/i/f'),
  bash('nohup op read op://v/i/f'),
  bash('nice op read op://v/i/f'),
  bash('nice -n 5 op read op://v/i/f'),
  bash('timeout 5 op read op://v/i/f'),
  bash('timeout 5s op item get login --format json'),
  bash('xargs -n1 op read <refs.txt'),
  bash('cat refs.txt | xargs -n 1 op read'),
  bash('FOO="a b" op read op://v/i/f'),
  bash("FOO='a b' BAR=1 op read op://v/i/f"),
  bash('op inject -i template.env'),
  bash('op item get login --format json'),
  bash('OP_FORMAT=json op item get login'),
  bash('op item get login --reveal'),
  bash('echo x | op document get doc'),
  bash('op service-account create agent'),
  bash('op --account my read op://v/i/f'),
  bash('op --cache=false item get x --reveal'),
  bash('op -v --account my item get x --format json'),
  bash('op inject -i template.env | grep -o X'),
  bash('op --account my inject -i template.env; cat -o'),
]

const allowed: Case[] = [
  ['Read', 'Read of a regular file', { file_path: '@WORK@/plain.txt' }],
  ['Read', 'Read of /dev/stdin', { file_path: '/dev/stdin' }],
  ['Grep', 'Grep in a directory', { pattern: 'x', path: '@WORK@' }],
  bash('echo x > /dev/stderr'),
  bash('echo x >/dev/stdout'),
  bash('echo x | tee /dev/stderr'),
  bash('jq . /dev/stdin'),
  bash('cat /dev/fd/0'),
  bash('echo x 2>&1 >/dev/null'),
  bash('git commit -m "guard: block op read and op inject"'),
  bash('echo "use op read only through op run"'),
  bash('ls -la'),
  bash('\n'),
  bash('   \n\t\n'),
  bash('echo a\n\n   \necho b'),
  bash('op item list'),
  bash('op inject -i template.env -o out.env'),
  bash('op --account my inject -i template.env --out-file out.env | cat out.env'),
  bash('op document get doc -o out.pdf'),
  bash('cat plain.txt'),
  bash('sudo ls'),
]

const fill = (input: Record<string, string>) =>
  Object.fromEntries(Object.entries(input).map(([key, value]) => [key, value.replaceAll('@WORK@', work)]))

for (const shell of [systemBash, modernBash as string]) {
  for (const shape of ['claude', 'codex'] as const) {
    describe(`${shell} ${shape} payload`, () => {
      test.each(denied)('denies %s: %s', async (tool, _name, input) => {
        expect(await decision(shell, payload(shape, tool, fill(input)))).toBe('deny')
      })
      test.each(allowed)('allows %s: %s', async (tool, _name, input) => {
        expect(await decision(shell, payload(shape, tool, fill(input)))).toBe('allow')
      })
    })
  }
}
