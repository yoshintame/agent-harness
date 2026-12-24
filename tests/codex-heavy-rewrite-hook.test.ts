import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const jq = Bun.which('jq')
const codex = Bun.which('codex')
const { hooks } = Bun.TOML.parse(readFileSync(join(root, 'codex/hooks.toml'), 'utf8')) as {
  hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>
}
const bashHooks = (hooks.PreToolUse ?? []).filter((group) => group.matcher === '^Bash$').flatMap((group) => group.hooks)
const hook = join(root, 'codex/hooks/heavy-rewrite.sh')
const repoConfig = readFileSync(join(root, 'codex/config.harness.toml'), 'utf8')

let tmp: string
let bin: string
let tools: string
let codexBin: string
let dir: string
let home: string
let homes = 0

function script(path: string, body: string) {
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

function codexHome({ heavyDir = dir, config, rules }: { heavyDir?: string; config?: string; rules?: string } = {}) {
  const path = join(tmp, `codex-home-${homes++}`)
  mkdirSync(path)
  writeFileSync(join(path, 'config.toml'), config ?? repoConfig.replace(/HEAVY_DIR = "[^"]*"/, `HEAVY_DIR = "${heavyDir}"`))
  if (rules !== undefined) {
    mkdirSync(join(path, 'rules'))
    writeFileSync(join(path, 'rules', 'test.rules'), rules)
  }
  return path
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'codex-heavy-rewrite-test-'))
  bin = join(tmp, 'bin')
  tools = join(tmp, 'tools')
  codexBin = join(tmp, 'codex-bin')
  dir = join(tmp, 'heavy')
  for (const d of [bin, tools, codexBin]) mkdirSync(d)
  symlinkSync(jq!, join(tools, 'jq'))
  if (codex) symlinkSync(codex, join(codexBin, 'codex'))
  script(join(bin, 'heavy'), '#!/bin/sh\nexit 0\n')
  home = codexHome()
})

afterAll(() => {
  rmSync(tmp, { force: true, recursive: true })
})

type Run = { env?: Record<string, string>; path?: string; script?: string; codexHome?: string }

function run(input: string, { env = {}, path, script = hook, codexHome = home }: Run = {}) {
  if (!jq) throw new Error('jq not found on PATH')
  const result = Bun.spawnSync([script], {
    cwd: tmp,
    env: { PATH: path ?? [bin, tools, '/usr/bin', '/bin'].join(':'), HOME: tmp, CODEX_HOME: codexHome, ...env },
    stdin: Buffer.from(input),
  })
  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: '' })
  return result.stdout.toString()
}

const call = (command: unknown, rest: Record<string, unknown> = {}) =>
  JSON.stringify({
    session_id: '00000000-0000-4000-8000-000000000001',
    turn_id: 'turn',
    transcript_path: '/tmp/codex/sessions/rollout.jsonl',
    cwd: tmp,
    hook_event_name: 'PreToolUse',
    model: 'gpt-5',
    permission_mode: 'default',
    tool_name: 'Bash',
    tool_use_id: 'call_1',
    tool_input: { command },
    ...rest,
  })

const rewritten = (command: string) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { command } },
})

const C = (cmd: string) => `heavy --pool checks --slots 2 --no-skip-ci --dir D -- ${cmd}`
const F = (cmd: string) => `heavy --pool full --slots 1 --no-skip-ci --dir D -- ${cmd}`
const expand = (expected: string, heavyDir = dir) =>
  rewritten(expected.replaceAll('heavy --pool', `${bin}/heavy --pool`).replaceAll(' D ', ` ${heavyDir} `))

test('is registered as a Codex PreToolUse hook on Bash', () => {
  expect(bashHooks.map((h) => h.command)).toContain('codex/hooks/heavy-rewrite.sh')
})

test.each([
  ['bun run test', F('bun run test')],
  ['cd app && bunx tsc --noEmit', `cd app && ${C('bunx tsc --noEmit')}`],
  ['bunx vitest run src/a.test.ts 2>&1 | tail -20', `${C('bunx vitest run src/a.test.ts 2>&1')} | tail -20`],
  ['cargo test -p core', F('cargo test -p core')],
  ['pnpm t', F('pnpm t')],
  ['npm t', F('npm t')],
  ['bun test', F('bun test')],
  ["docker run --rm -v \"$PWD:/w\" node:22 sh -c 'npm test'", F("docker run --rm -v \"$PWD:/w\" node:22 sh -c 'npm test'")],
])('rewrites heavy %j', (command, expected) => {
  expect(JSON.parse(run(call(command)))).toEqual(expand(expected))
})

test.each([
  'git status',
  'ls -la src',
  'echo test',
  'rg build src',
  'bun install',
  'docker ps',
  'bunx vitest --watch',
])('returns nothing for non-heavy %j', (command) => {
  expect(run(call(command))).toBe('')
})

test.each([
  'heavy --pool full -- bun run test',
  `${bin}/heavy --pool checks --slots 2 -- bunx tsc --noEmit`,
  'HEAVY_HELD=1 bun run test',
])('returns nothing for a command that already handles the queue: %j', (command) => {
  expect(run(call(command))).toBe('')
})

test('returns nothing when HEAVY_HELD is set', () => {
  expect(run(call('bun run test'), { env: { HEAVY_HELD: '1' } })).toBe('')
})

test.each([
  'sudo darwin-rebuild switch --flake .',
  '/usr/bin/sudo -n darwin-rebuild switch',
  'timeout 3600 sudo nix build',
  'cargo build && sudo true',
  'cargo build; s\\udo true',
  "cargo build && bash -c 'sudo true'",
])('never rewrites a command with a sudo segment %j', (command) => {
  expect(run(call(command))).toBe('')
})

test('returns nothing for a tool call on a remote target', () => {
  expect(run(call('cargo test', { tool_target_is_remote: true }))).toBe('')
  expect(JSON.parse(run(call('cargo test', { tool_target_is_remote: false })))).toEqual(expand(F('cargo test')))
})

test.each([
  '',
  '{',
  'not json',
  '{}',
  '[]',
  call(null),
  call(42),
  call(['bun', 'run', 'test']),
  call('bun run test', { tool_name: 'apply_patch' }),
  call('bun run test', { tool_name: 'mcp__fs__read' }),
  call('bun run test', { hook_event_name: 'PostToolUse' }),
  JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }),
])('returns nothing for malformed or unsupported input %j', (input) => {
  expect(run(input)).toBe('')
})

describe('takes the queue directory from shell_environment_policy.set in the Codex config, as Codex shells get it', () => {
  test('an inherited HEAVY_DIR in the hook environment does not split the queue', () => {
    expect(JSON.parse(run(call('cargo test'), { env: { HEAVY_DIR: join(tmp, 'inherited') } }))).toEqual(expand(F('cargo test')))
    expect(existsSync(join(tmp, 'inherited'))).toBe(false)
  })

  test('reads a [shell_environment_policy.set] table', () => {
    const table = join(tmp, 'table-heavy')
    const codexHomeDir = codexHome({ config: `model = "x"\n\n[shell_environment_policy.set]\nHEAVY_DIR = "${table}" # queue\n\n[other]\nHEAVY_DIR = "/nope/x"\n` })
    expect(JSON.parse(run(call('cargo test'), { codexHome: codexHomeDir }))).toEqual(expand(F('cargo test'), table))
  })

  test.each([
    ['no HEAVY_DIR', '[shell_environment_policy]\nset = { HEAVY_LOG = "/tmp/x/log" }\n'],
    ['HEAVY_DIR set twice', '[shell_environment_policy]\nset = { HEAVY_DIR = "TMP/a" }\nset.HEAVY_DIR = "TMP/b"\n'],
    ['HEAVY_DIR outside shell_environment_policy.set', '[env]\nHEAVY_DIR = "TMP/a"\n'],
  ])('returns nothing with %s', (_, config) => {
    expect(run(call('cargo test'), { codexHome: codexHome({ config: config.replaceAll('TMP', tmp) }) })).toBe('')
  })

  test('returns nothing without a config file', () => {
    expect(run(call('cargo test'), { codexHome: join(tmp, 'no-codex-home') })).toBe('')
  })
})

describe('fails open without a rewrite', () => {
  test('when heavy is not on PATH', () => {
    expect(run(call('bun run test'), { path: [tools, '/usr/bin', '/bin'].join(':') })).toBe('')
  })

  test('when the command does not scan safely', () => {
    expect(run(call('echo ${HOME} && bun run test'))).toBe('')
  })

  test('when the heavy directory is relative', () => {
    expect(run(call('bun run test'), { codexHome: codexHome({ heavyDir: 'heavy' }) })).toBe('')
  })

  test('when the parent of the heavy directory is writable by others', () => {
    const open = join(tmp, 'open')
    mkdirSync(open)
    chmodSync(open, 0o777)
    expect(run(call('bun run test'), { codexHome: codexHome({ heavyDir: join(open, 'heavy') }) })).toBe('')
  })

  test('when its library is missing', () => {
    const copy = join(tmp, 'detached', 'a', 'b')
    mkdirSync(copy, { recursive: true })
    copyFileSync(hook, join(copy, 'heavy-rewrite.sh'))
    chmodSync(join(copy, 'heavy-rewrite.sh'), 0o755)
    expect(run(call('bun run test'), { script: join(copy, 'heavy-rewrite.sh') })).toBe('')
  })
})

test('creates a missing parent and heavy directory with mode 0700', () => {
  const nested = join(tmp, 'fresh', 'heavy')
  expect(JSON.parse(run(call('bun run lint'), { codexHome: codexHome({ heavyDir: nested }) }))).toEqual(
    rewritten(`${bin}/heavy --pool checks --slots 2 --no-skip-ci --dir ${nested} -- bun run lint`),
  )
  expect(statSync(join(tmp, 'fresh')).mode & 0o777).toBe(0o700)
  expect(statSync(nested).mode & 0o777).toBe(0o700)
})

describe('when a concurrent call creates the directories first', () => {
  const racePath = (body: string) => {
    const raceBin = join(tmp, `race-bin-${homes++}`)
    mkdirSync(raceBin)
    script(join(raceBin, 'mkdir'), body)
    return [raceBin, bin, tools, '/usr/bin', '/bin'].join(':')
  }

  test('still rewrites when mkdir fails because the directory now exists', () => {
    const nested = join(tmp, 'raced', 'heavy')
    const path = racePath('#!/bin/sh\n/bin/mkdir "$@" || exit 2\necho "mkdir: File exists" >&2\nexit 1\n')
    expect(JSON.parse(run(call('bun run lint'), { path, codexHome: codexHome({ heavyDir: nested }) }))).toEqual(
      rewritten(`${bin}/heavy --pool checks --slots 2 --no-skip-ci --dir ${nested} -- bun run lint`),
    )
    expect(statSync(join(tmp, 'raced')).mode & 0o777).toBe(0o700)
    expect(statSync(nested).mode & 0o777).toBe(0o700)
  })

  test('returns nothing when the directory that won the race is a symlink', () => {
    const nested = join(tmp, 'raced-link', 'heavy')
    mkdirSync(join(tmp, 'raced-link'), { mode: 0o700 })
    mkdirSync(join(tmp, 'link-target'), { mode: 0o700 })
    const path = racePath(`#!/bin/sh\nfor a; do last=$a; done\nln -s '${join(tmp, 'link-target')}' "$last"\nexit 1\n`)
    expect(run(call('bun run lint'), { path, codexHome: codexHome({ heavyDir: nested }) })).toBe('')
    expect(lstatSync(nested).isSymbolicLink()).toBe(true)
  })

  test('returns nothing when the parent that won the race is writable by others', () => {
    const nested = join(tmp, 'raced-open', 'heavy')
    const path = racePath('#!/bin/sh\nfor a; do last=$a; done\n/bin/mkdir -m 777 "$last" && chmod 777 "$last"\nexit 1\n')
    expect(run(call('bun run lint'), { path, codexHome: codexHome({ heavyDir: nested }) })).toBe('')
    expect(existsSync(nested)).toBe(false)
  })
})

describe('keeps exec policy: rewrites only when Codex rules neither prompt for nor forbid the original command', () => {
  const policyPath = () => [bin, tools, codexBin, '/usr/bin', '/bin'].join(':')
  const withRules = (rules: string, command: string, rest: Record<string, unknown> = {}) =>
    run(call(command, rest), { path: policyPath(), codexHome: codexHome({ rules }) })

  test.skipIf(!codex).each([
    ['a prompt rule on the command', 'prefix_rule(pattern=["cargo", "test"], decision="prompt")', 'cargo test -p core'],
    ['a forbidden rule on the program', 'prefix_rule(pattern=["cargo"], decision="forbidden")', 'cargo build'],
    ['a prompt rule on one segment', 'prefix_rule(pattern=["cargo", "test"], decision="prompt")', 'cd app && cargo test 2>&1 | tail -5'],
    ['a prompt rule on a quoted argument', 'prefix_rule(pattern=["cargo", "test", "-p", "my crate"], decision="prompt")', "cargo test -p 'my crate'"],
    ['a prompt rule on an absolute program path', 'prefix_rule(pattern=["cargo", "test"], decision="prompt")', '/usr/local/bin/cargo test'],
  ])('returns nothing for %s', (_, rules, command) => {
    expect(withRules(rules, command)).toBe('')
  })

  test.skipIf(!codex || !existsSync('/bin/zsh'))('returns nothing for a prompt rule on the zsh -lc wrapper', () => {
    expect(withRules('prefix_rule(pattern=["/bin/zsh", ["-lc", "-c"], "cargo build"], decision="prompt")', 'cargo build')).toBe('')
  })

  test.skipIf(!codex)('returns nothing for a prompt rule in a project .codex/rules above the cwd', () => {
    const project = join(tmp, 'project')
    mkdirSync(join(project, '.codex', 'rules'), { recursive: true })
    mkdirSync(join(project, 'sub'))
    writeFileSync(join(project, '.codex', 'rules', 'p.rules'), 'prefix_rule(pattern=["cargo", "test"], decision="prompt")\n')
    expect(run(call('cargo test', { cwd: join(project, 'sub') }), { path: policyPath() })).toBe('')
  })

  test.skipIf(!codex).each([
    ['an allow rule', 'prefix_rule(pattern=["cargo", "test"], decision="allow")', 'cargo test -p core', F('cargo test -p core')],
    ['rules that do not match', 'prefix_rule(pattern=["cargo", "test", "--release"], decision="forbidden")\nprefix_rule(pattern=["git"], decision="prompt")', 'cargo test -p core', F('cargo test -p core')],
    ['a non-matching prompt rule on another segment', 'prefix_rule(pattern=["echo", "nope"], decision="prompt")', 'echo ok && cargo test', `echo ok && ${F('cargo test')}`],
  ])('rewrites with %s', (_, rules, command, expected) => {
    expect(JSON.parse(withRules(rules, command))).toEqual(expand(expected))
  })

  test.skipIf(!codex)('returns nothing when a rules file does not parse', () => {
    expect(withRules('prefix_rule(pattern=[', 'cargo test')).toBe('')
  })

  test('returns nothing when rules exist and the codex CLI is not on PATH', () => {
    expect(run(call('cargo test'), { codexHome: codexHome({ rules: 'prefix_rule(pattern=["git"], decision="allow")\n' }) })).toBe('')
  })

  const fakeCodex = (body: string) => {
    const fake = join(tmp, `fake-codex-${homes++}`)
    mkdirSync(fake)
    script(join(fake, 'codex'), body)
    return [bin, tools, fake, '/usr/bin', '/bin'].join(':')
  }
  const allowRules = 'prefix_rule(pattern=["git"], decision="allow")\n'

  test.each([
    ['exits non-zero', '#!/bin/sh\necho \'{"matchedRules":[]}\'\nexit 1\n'],
    ['prints no JSON', '#!/bin/sh\necho oops\n'],
    ['reports an unknown decision', '#!/bin/sh\necho \'{"matchedRules":[],"decision":"promptUser"}\'\n'],
    ['prints an empty object', '#!/bin/sh\necho \'{}\'\n'],
    ['omits matchedRules', '#!/bin/sh\necho \'{"other":1}\'\n'],
    ['prints matchedRules that is not an array', '#!/bin/sh\necho \'{"matchedRules":{}}\'\n'],
    ['reports matched rules without a decision', '#!/bin/sh\necho \'{"matchedRules":[{"prefixRuleMatch":{"matchedPrefix":["cargo"],"decision":"prompt"}}]}\'\n'],
    ['prints a null decision', '#!/bin/sh\necho \'{"matchedRules":[],"decision":null}\'\n'],
    ['prints more than one JSON value', '#!/bin/sh\necho \'{"matchedRules":[]}\'\necho \'{"decision":"prompt"}\'\n'],
    ['allows without matchedRules', '#!/bin/sh\necho \'{"decision":"allow"}\'\n'],
    ['allows with matchedRules that is not an array', '#!/bin/sh\necho \'{"matchedRules":{"prefixRuleMatch":{"matchedPrefix":["cargo"],"decision":"allow"}},"decision":"allow"}\'\n'],
    ['allows with no matched rules', '#!/bin/sh\necho \'{"matchedRules":[],"decision":"allow"}\'\n'],
    ['allows with a matched rule that is not allow', '#!/bin/sh\necho \'{"matchedRules":[{"prefixRuleMatch":{"matchedPrefix":["cargo","test"],"decision":"allow"}},{"prefixRuleMatch":{"matchedPrefix":["cargo"],"decision":"prompt"}}],"decision":"allow"}\'\n'],
  ])('returns nothing when the codex CLI %s', (_, body) => {
    expect(run(call('cargo test'), { path: fakeCodex(body), codexHome: codexHome({ rules: allowRules }) })).toBe('')
  })

  test('returns nothing when the codex CLI does not answer in time', () => {
    const started = Date.now()
    expect(run(call('cargo test'), { path: fakeCodex('#!/bin/sh\nsleep 30\n'), codexHome: codexHome({ rules: allowRules }) })).toBe('')
    expect(Date.now() - started).toBeLessThan(15000)
  }, 20000)

  test('rewrites when the codex CLI reports allow with allow rule matches for every check', () => {
    const path = fakeCodex('#!/bin/sh\necho \'{"matchedRules":[{"prefixRuleMatch":{"matchedPrefix":["cargo","test"],"decision":"allow","justification":"ok"}},{"prefixRuleMatch":{"matchedPrefix":["cargo"],"decision":"allow","resolvedProgram":"/usr/local/bin/cargo"}}],"decision":"allow"}\'\n')
    expect(JSON.parse(run(call('cargo test'), { path, codexHome: codexHome({ rules: allowRules }) }))).toEqual(expand(F('cargo test')))
  })

  test('rewrites when the codex CLI reports no match for every check', () => {
    const path = fakeCodex('#!/bin/sh\necho \'{"matchedRules":[]}\'\n')
    expect(JSON.parse(run(call('cargo test'), { path, codexHome: codexHome({ rules: allowRules }) }))).toEqual(expand(F('cargo test')))
  })
})
