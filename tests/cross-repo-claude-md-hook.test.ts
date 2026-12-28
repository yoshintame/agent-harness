import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const HOOK = resolve(import.meta.dir, '../claude/hooks/cross-repo-claude-md.sh')

let sandbox: string
let target: string
let env: Record<string, string>

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'cross-repo-md-')))
  target = join(sandbox, 'target')
  env = { PATH: String(process.env.PATH), HOME: join(sandbox, 'home'), TMPDIR: join(sandbox, 'tmp'), GIT_CONFIG_NOSYSTEM: '1' }
  for (const dir of ['home/.claude', 'tmp', 'session', 'target']) mkdirSync(join(sandbox, dir), { recursive: true })
  for (const repo of ['session', 'target']) expect(Bun.spawnSync(['git', 'init', '-q', join(sandbox, repo)], { env }).exitCode).toBe(0)
  trust(target)
})

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

function trust(...trustedDirectories: string[]): void {
  writeFileSync(join(sandbox, 'home/.claude/settings.json'), JSON.stringify({ trustedDirectories }))
}

function runHook() {
  const input = { tool_name: 'Read', tool_input: { file_path: join(target, 'file.txt') }, cwd: join(sandbox, 'session'), session_id: 'test' }
  const { exitCode, stdout, stderr } = Bun.spawnSync(['bash', HOOK], { env, stdin: Buffer.from(JSON.stringify(input)) })
  return { code: exitCode, out: stdout.toString(), err: stderr.toString() }
}

test.each([
  ['AGENTS.md alone', ['AGENTS.md'], 'AGENTS.md'],
  ['CLAUDE.md alone', ['CLAUDE.md'], 'CLAUDE.md'],
  ['CLAUDE.md ahead of AGENTS.md', ['AGENTS.md', 'CLAUDE.md'], 'CLAUDE.md'],
])('a trusted repository delivers %s', (_, files, expected) => {
  for (const file of files) writeFileSync(join(target, file), `rules from ${file}\n`)
  const { code, out, err } = runHook()
  expect({ code, err }).toEqual({ code: 0, err: '' })
  expect(JSON.parse(out)).toEqual({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: `Cross-repo project instructions from ${join(target, expected)}:\n\nrules from ${expected}`,
    },
  })
})

test('a CLAUDE.md that only imports AGENTS.md delivers AGENTS.md', () => {
  writeFileSync(join(target, 'CLAUDE.md'), '@AGENTS.md\n')
  writeFileSync(join(target, 'AGENTS.md'), 'rules from AGENTS.md\n')
  const { code, out, err } = runHook()
  expect({ code, err }).toEqual({ code: 0, err: '' })
  expect(JSON.parse(out).hookSpecificOutput.additionalContext).toBe(
    `Cross-repo project instructions from ${join(target, 'AGENTS.md')}:\n\nrules from AGENTS.md`,
  )
})

test('an untrusted repository delivers nothing', () => {
  trust(join(sandbox, 'other'))
  writeFileSync(join(target, 'AGENTS.md'), 'rules\n')
  writeFileSync(join(target, 'CLAUDE.md'), 'rules\n')
  expect(runHook()).toEqual({ code: 0, out: '', err: '' })
})
