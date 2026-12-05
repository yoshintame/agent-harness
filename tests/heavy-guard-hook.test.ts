import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

const hook = join(import.meta.dir, '../claude/hooks/heavy-guard.sh')
const jq = Bun.which('jq')
const base = `/tmp/claude-${process.getuid!()}`
const dir = `${base}/heavy`

type Output = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: unknown } }

function runHook(command: string, env: Record<string, string> = { HEAVY_DIR: dir }): Output | null {
  if (!jq) throw new Error('jq not found on PATH')
  const result = Bun.spawnSync(['/bin/bash', hook], {
    env: { PATH: [dirname(jq), '/usr/bin', '/bin'].join(':'), HOME: '/nonexistent', ...env },
    stdin: Buffer.from(JSON.stringify({ tool_name: 'Bash', tool_input: { command } })),
  })
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
  const out = result.stdout.toString().trim()
  return out ? (JSON.parse(out) as Output) : null
}

const tamper = [
  `rm -rf ${dir}`,
  `rm -rf ${dir}/checks`,
  `rm /private${dir}/full/slot-0`,
  `rm -rf "${dir}"`,
  `cd x && rmdir ${dir}/full`,
  `mv ${dir} /tmp/old`,
  `truncate -s 0 ${dir}/log.jsonl`,
  'rm -rf "$HEAVY_DIR"',
  'rm -rf ${HEAVY_DIR}/checks',
  `sudo rm -rf ${dir}*`,
  `find ${dir} -type f -delete`,
  `rm -rf ${base}`,
  `rm -rf ${base}/*`,
  `env FOO=1 rm -f ${dir}/full/slot-0`,
  `tools=(a b); rm -rf ${dir}`,
  `x=\${y}; rm -rf ${dir}`,
  `x=\${y}; rm -rf /private${dir}/full`,
  `x=\${y}; rm -rf ${base}`,
  `x=\${y}; rm -rf ${base}/*`,
  'x=${y}; rm -rf ${HEAVY_DIR}',
  `rm -rf node_modules/.cache\\\n  ${dir}`,
  'rm -rf\\\n $HEAVY_DIR',
  `rm -rf ${dir}\\\n/checks`,
  'r\\\nm -rf $HEAVY_DIR',
  `rm -rf ${base.slice(0, 8)}\\\n${base.slice(8)}/hea\\\nvy`,
]

test.each(tamper)('denies %j', (command) => {
  const out = runHook(command)
  expect(out?.hookSpecificOutput?.permissionDecision).toBe('deny')
  expect(out?.hookSpecificOutput?.permissionDecisionReason).toContain(dir)
})

const harmless = [
  `rm -rf ${dir}-probe`,
  `rm -rf ${base}/other`,
  `ls ${dir}`,
  'heavy --pool checks --status',
  `cat ${dir}/log.jsonl`,
  `echo "never rm ${dir}"`,
  `git commit -m "do not rm -rf ${dir}"`,
  `cat <<'EOF'\nrm -rf ${dir}\nEOF`,
  `find ${dir} -name 'slot-*'`,
  'bun run test',
  `printf '%s\\n' 'rm -rf $HEAVY_DIR'`,
  `x=\${y}; rm -rf ${base}/foo`,
  `echo "$(date)"; rm -rf ${base}/-Users-me/session/tasks`,
  `x=\${y}; rm -rf ${dir}-probe`,
  `rm -rf ${dir}-pro\\\nbe`,
  `rm -rf a\\\nb && ls ${dir}`,
]

test.each(harmless)('does not deny %j', (command) => {
  expect(runHook(command)).toBeNull()
})

test('guards the default per-user directory when HEAVY_DIR is unset', () => {
  const out = runHook(`rm -rf ${dir}`, {})
  expect(out?.hookSpecificOutput?.permissionDecision).toBe('deny')
})

test('never rewrites the command', () => {
  for (const command of [...tamper, ...harmless]) {
    expect(runHook(command)?.hookSpecificOutput?.updatedInput).toBeUndefined()
  }
})
