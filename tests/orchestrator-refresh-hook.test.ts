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
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const hook = join(import.meta.dir, '../claude/hooks/orchestrator-refresh.sh')

let tmp: string
let harness: string
let bin: string
let calls: string

function fakeClaude(name: string, version: string) {
  const path = join(tmp, name)
  writeFileSync(path, `#!/bin/sh\necho x >> "${calls}"\necho "${version} (Claude Code)"\n`)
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

const versionCalls = () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').length - 1 : 0)
const state = () => join(tmp, 'home/.local/state/orchestrator-refresh')

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'orchestrator-refresh-hook-test-'))
  harness = join(tmp, 'harness')
  bin = join(tmp, 'bin')
  calls = join(tmp, 'calls')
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

test('runs claude --version once while the resolved binary and its mtime stay the same', () => {
  runHook()
  runHook()
  runHook()
  expect(versionCalls()).toBe(1)
})

test('asks claude again when the binary mtime changes', () => {
  runHook()
  const later = new Date(Date.now() + 60_000)
  utimesSync(join(tmp, 'claude-2.0.0'), later, later)
  runHook()
  expect(versionCalls()).toBe(2)
})

test('asks claude again when the claude link resolves to another binary', () => {
  const same = new Date('2026-01-01T00:00:00Z')
  utimesSync(join(tmp, 'claude-2.0.0'), same, same)
  runHook()
  rmSync(join(bin, 'claude'))
  symlinkSync(fakeClaude('claude-2.1.0', '2.1.0'), join(bin, 'claude'))
  utimesSync(join(tmp, 'claude-2.1.0'), same, same)
  vendor('2.1.0')
  runHook()
  expect(versionCalls()).toBe(2)
  expect(readFileSync(join(state(), 'claude-version'), 'utf8').split('\n')[1]).toBe('2.1.0')
})

test('a cached version still triggers the refresh path once per version', () => {
  runHook()
  vendor('1.9.0')
  expect(runHook()).toBe('')
  expect(existsSync(join(state(), 'attempted/2.0.0'))).toBe(true)
  const result = JSON.parse(readFileSync(join(state(), 'result.json'), 'utf8'))
  expect(result.version).toBe('2.0.0')
  expect(result.message).toContain('bun was not found')
  rmSync(join(state(), 'result.json'))
  expect(runHook()).toBe('')
  expect(existsSync(join(state(), 'result.json'))).toBe(false)
  expect(versionCalls()).toBe(1)
})

test('skips the cache when the binary mtime cannot be read', () => {
  writeFileSync(join(bin, 'stat'), '#!/bin/sh\nexit 1\n')
  chmodSync(join(bin, 'stat'), 0o755)
  runHook()
  runHook()
  expect(versionCalls()).toBe(2)
  expect(existsSync(join(state(), 'claude-version'))).toBe(false)
})
