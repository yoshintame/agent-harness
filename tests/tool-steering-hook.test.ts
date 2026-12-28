import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const hook = join(import.meta.dir, '../shared/hooks/tool-steering.sh')
let tmp: string

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'tool-steering-hook-test-'))
  for (const shell of ['zsh', 'bash']) {
    const context = `<environment_context>\n  <shell>${shell}</shell>\n</environment_context>`
    const lines = [{ type: 'session_meta' }, { type: 'response_item', payload: { content: [{ text: context }] } }]
    writeFileSync(join(tmp, `${shell}.jsonl`), lines.map((line) => JSON.stringify(line)).join('\n'))
  }
  writeFileSync(join(tmp, 'none.jsonl'), '{}\n')
})

afterAll(() => rmSync(tmp, { recursive: true, force: true }))

type Payload = Record<string, unknown>

function reason(command: string, { shell = 'zsh', ...rest }: { shell?: string } & Payload = {}): string | undefined {
  const input = {
    hook_event_name: 'PreToolUse',
    turn_id: 'turn',
    transcript_path: join(tmp, `${shell}.jsonl`),
    tool_name: 'Bash',
    tool_input: { command },
    ...rest,
  }
  const result = Bun.spawnSync([hook], { stdin: Buffer.from(JSON.stringify(input)) })
  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: '' })
  const output = result.stdout.toString()
  if (output === '') return undefined
  const { hookSpecificOutput } = JSON.parse(output)
  expect(hookSpecificOutput).toEqual({
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: expect.any(String),
  })
  return hookSpecificOutput.permissionDecisionReason
}

const traps = [
  'status=1',
  'make; status=$?',
  'if make; then status=0; fi',
  'case $x in a) status=1;; esac',
  'A=1 status=2 make',
  'f() { local status=$?; }',
  'export -r path=/x',
  'path=/x ls',
  'for path in a b; do echo x; done',
  'ls | while IFS= read -r path; do echo x; done',
  'read -r name status',
  'a | b; echo $PIPESTATUS',
  'a | b; echo "exit ${PIPESTATUS[0]}"',
  '[[ $x =~ a ]] && echo ${BASH_REMATCH[1]}',
  'echo "${!name}"',
  'echo "${!list[@]}"',
  'echo ${list[0]}',
  "bash -c 'true'\nstatus=1",
  "cat <<'EOF' > x.sh\nok\nEOF\nstatus=1",
  'for i in 0 1 2; do echo "$root/${dirs[$i]}"; done',
  'for i in {0..2}; do echo ${dirs[${i}]}; done',
  'for i in $(seq 0 $((n - 1))); do echo "${dirs[i]}"; done',
  'for ((i=0; i<3; i++)); do echo ${dirs[i]}; done',
  'for (( i = 0; i < $((n - 1)); i++ )); do\n  echo "${dirs[$i]}"\ndone',
  'i=0; while [ $i -lt 3 ]; do echo "${dirs[$i]}"; i=$((i+1)); done',
  'rsync -a a/ host:b/; status=$?',
  "ssh host 'make'; status=$?",
  'if ! status=$(make); then echo x; fi',
  '! path=$(pwd)',
  'make && \\\n  status=$?',
  'echo "a \\\n${!v}"',
  'case $x in status=*) path=/x;; esac',
  '(case $x in a) ;; esac; status=1)',
  'if [[ $x =~ ^(a|b)$ ]]; then status=1; fi',
]

test.each(traps)('Codex in zsh denies %j with the bash -c hint', (command) => {
  expect(reason(command)).toContain("bash -c '...'")
})

test.each([
  'exit_status=1; git status; echo $status',
  'path=(/x $path)',
  'FILE_PATH=/x; tool --path=/y --status=open',
  'gh api repos/x -f status=open',
  'gh api repos/x \\\n  status=open',
  'env status=1 make',
  'export A=1; echo status=1',
  'echo waiting for status, read path',
  'echo ${#list[@]} ${list[1]} $! $#',
  "bash -c 'status=1; a | b; echo ${PIPESTATUS[0]} ${!v}'",
  'bash -c "status=1; echo \\${PIPESTATUS[0]} \\$BASH_REMATCH"',
  "bash <<'EOF'\nit's\nstatus=1\necho ${!v}\nEOF",
  'cat <<-EOF > x.py\n\tstatus=1\n\tEOF\necho ok',
  "git commit -m \"$(cat <<'EOF'\nfix: keep path=/x\nstatus=1\nEOF\n)\"",
  "rg '\\$PIPESTATUS|status=' .",
  "echo $'it\\'s\\nstatus=1'",
  'echo ok # status=1; ${!v}',
  'for k in a b; do echo ${map[$k]}; done',
  'for i in 1 2 10; do echo ${dirs[$i]}; done',
  'declare -A map; for k in 0 1; do echo ${map[$k]}; done',
  'for i in 0 1; do echo "${dirs[$i + 1]} ${dirs[i+1]} ${dirs[$((i+1))]} ${name:$i:1}"; done',
  'for ((i=1; i<=3; i++)); do echo ${dirs[i]}; done',
  'i=0; for x in a b; do i=$((i+1)); echo ${dirs[$i]}; done',
  "ssh host 'status=1; echo ${PIPESTATUS[0]}'",
  "ssh host bash <<'EOF'\nstatus=1\nEOF",
  'ssh host npm test',
  'case $x in status=*) echo a;; path=*|status=*) echo b;; esac',
  'case "$x" in\n  a) echo a ;; # first\n  (status=*|path=*)\n    echo b ;;\nesac',
  '[[ $x =~ ^(status=|path=) ]] && echo ok',
])('Codex in zsh allows %j', (command) => {
  expect(reason(command)).toBeUndefined()
})

test('a command that begins with -e is checked as text, not run as Perl', () => {
  const effect = join(tmp, 'executed')
  expect(reason(`-eBEGIN { open my $f, ">", "${effect}" }`)).toBeUndefined()
  expect(existsSync(effect)).toBe(false)
  expect(reason('-e 1; status=1')).toContain('zsh')
})

test('the zsh check needs a Codex payload whose transcript names zsh', () => {
  const silent: Payload[] = [
    { shell: 'bash' },
    { shell: 'none' },
    { turn_id: undefined },
    { transcript_path: null },
    { transcript_path: join(tmp, 'missing.jsonl') },
    { tool_target_is_remote: true },
  ]
  for (const extra of silent) expect({ extra, reason: reason('status=1', extra) }).toEqual({ extra, reason: undefined })
})

test('package managers are redirected for both clients, and tests go through the package script', () => {
  for (const extra of [{}, { turn_id: undefined }]) {
    expect(reason('npm test', extra)).toContain('npm test -> bun run test')
    expect(reason('pip install x', extra)).toContain('uv pip install')
    expect(reason('echo "npm test"', extra)).toBeUndefined()
  }
})
