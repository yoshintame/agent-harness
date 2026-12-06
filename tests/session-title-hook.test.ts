import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const hook = join(import.meta.dir, '../shared/hooks/session-title.sh')

let tmp: string
let home: string
let bin: string

function runHook(input: Record<string, unknown>, env: Record<string, string> = {}) {
  const result = Bun.spawnSync(['bash', hook], {
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, ...env },
    stdin: Buffer.from(JSON.stringify(input)),
  })
  expect(result.exitCode).toBe(0)
  return result.stdout.toString()
}

const instruction =
  '<session-naming>У сессии ещё нет имени. Прежде чем отвечать по существу, выведи из этого промпта название и пометь сессию активной: вызови скил rename-session со статусом active (эквивалент /rename-session active). Один вызов, дальше работай как обычно.</session-naming>\n'

const claudeInput = () => ({ session_id: 'sess-1', cwd: '/work/repo', transcript_path: join(tmp, 'transcript.jsonl'), prompt: 'привет' })
const codexInput = () => ({ session_id: 'thread-1', turn_id: 'turn-1', cwd: '/work/repo', prompt: 'привет' })

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'session-title-hook-test-'))
  home = join(tmp, 'home')
  bin = join(tmp, 'bin')
  mkdirSync(home)
  mkdirSync(bin)
  const jq = Bun.which('jq')
  if (!jq) throw new Error('jq not found on PATH')
  symlinkSync(jq, join(bin, 'jq'))
})

afterEach(() => {
  rmSync(tmp, { force: true, recursive: true })
})

test('an unnamed claude session gets the naming instruction', () => {
  expect(runHook(claudeInput())).toBe(instruction)
})

test('an unnamed codex session gets the naming instruction', () => {
  expect(runHook(codexInput())).toBe(instruction)
})

test('a named claude session gets no instruction', () => {
  writeFileSync(join(tmp, 'transcript.jsonl'), `${JSON.stringify({ type: 'custom-title', customTitle: 'Задача' })}\n`)

  expect(runHook(claudeInput())).toBe('')
})

test('a harness child claude session gets no instruction', () => {
  expect(runHook(claudeInput(), { AGENT_HARNESS_CHILD: '1' })).toBe('')
})

test('a harness child codex session gets no instruction', () => {
  expect(runHook(codexInput(), { AGENT_HARNESS_CHILD: '1' })).toBe('')
})
