import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const hook = join(import.meta.dir, '../claude/hooks/orchestrator-refresh.sh')

let tmp: string
let harness: string
let bin: string

function fakeClaude(name: string, version: string) {
  const path = join(tmp, name)
  writeFileSync(path, `#!/bin/sh\necho "${version} (Claude Code)"\n`)
  chmodSync(path, 0o755)
  return path
}

function vendor(version: string) {
  writeFileSync(join(harness, 'vendor/claude-code/VERSION'), `claude-code ${version}\n`)
}

function runHook() {
  const result = Bun.spawnSync(['bash', join(harness, 'claude/hooks/orchestrator-refresh.sh')], {
    env: { HOME: join(tmp, 'home'), PATH: `${bin}:/usr/bin:/bin` },
    stdin: Buffer.from('{}'),
  })
  expect(result.exitCode).toBe(0)
  return result.stdout.toString()
}

const state = () => join(tmp, 'home/.local/state/orchestrator-refresh')

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'orchestrator-refresh-hook-test-'))
  harness = join(tmp, 'harness')
  bin = join(tmp, 'bin')
  mkdirSync(join(harness, 'claude/hooks'), { recursive: true })
  mkdirSync(join(harness, 'vendor/claude-code'), { recursive: true })
  mkdirSync(join(tmp, 'home'))
  mkdirSync(bin)
  copyFileSync(hook, join(harness, 'claude/hooks/orchestrator-refresh.sh'))
  symlinkSync(fakeClaude('claude-2.0.0', '2.0.0'), join(bin, 'claude'))
  const jq = Bun.which('jq')
  if (!jq) throw new Error('jq not found on PATH')
  symlinkSync(jq, join(bin, 'jq'))
  vendor('2.0.0')
})

afterEach(() => {
  rmSync(tmp, { force: true, recursive: true })
})

test('a new claude version triggers the refresh path once and reports a missing bun', () => {
  vendor('1.9.0')
  expect(runHook()).toBe('')
  expect(existsSync(join(state(), 'attempted/2.0.0'))).toBe(true)
  const result = JSON.parse(readFileSync(join(state(), 'result.json'), 'utf8'))
  expect(result.version).toBe('2.0.0')
  expect(result.message).toContain('bun was not found')
  rmSync(join(state(), 'result.json'))
  expect(runHook()).toBe('')
  expect(existsSync(join(state(), 'result.json'))).toBe(false)
})

test('a claude version equal to the vendored one does nothing', () => {
  expect(runHook()).toBe('')
  expect(existsSync(join(state(), 'attempted'))).toBe(false)
})
