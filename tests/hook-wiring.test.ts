import { expect, test } from 'bun:test'
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const root = join(import.meta.dir, '..')

type Hook = { type: string; command: string }
type Group = { matcher?: string; hooks: Hook[] }

function executable(path: string) {
  if (!existsSync(path) || !statSync(path).isFile()) return false
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function commands(hooks: Record<string, Group[]>) {
  return Object.values(hooks).flatMap((groups) => groups.flatMap((group) => group.hooks.map((hook) => hook.command)))
}

test('every Codex hook command is a harness-relative path to an executable file', () => {
  const { hooks } = Bun.TOML.parse(readFileSync(join(root, 'codex/hooks.toml'), 'utf8')) as {
    hooks: Record<string, Group[]>
  }
  const list = commands(hooks)
  expect(list.length).toBeGreaterThan(0)
  for (const command of list) {
    expect({ command, absolute: isAbsolute(command) }).toEqual({ command, absolute: false })
    expect({ command, executable: executable(join(root, command)) }).toEqual({ command, executable: true })
  }
})

const inlineClaudeHooks: [event: string, prefix: string][] = [
  ['PermissionRequest', 'jq -c --arg ts '],
  ['SessionEnd', 'mkdir -p "$HOME/.local/state/agent-telemetry" && '],
]

test('every Claude hook command is an allow-listed inline command or one executable harness hook', () => {
  const { hooks } = JSON.parse(readFileSync(join(root, 'claude/settings.json'), 'utf8')) as {
    hooks: Record<string, Group[]>
  }
  const prefix = '$HOME/.claude/hooks/'
  const entries = Object.entries(hooks).flatMap(([event, groups]) =>
    groups.flatMap((group) => group.hooks.map((hook) => [event, hook.command] as const)),
  )
  expect(entries.length).toBeGreaterThan(0)
  for (const [event, command] of entries) {
    if (inlineClaudeHooks.some(([inlineEvent, start]) => inlineEvent === event && command.startsWith(start))) continue
    const name = command.startsWith(prefix) ? command.slice(prefix.length) : ''
    const sources = name ? ['claude/hooks', 'shared/hooks'].filter((dir) => executable(join(root, dir, name))) : []
    expect({ event, command, sources: sources.length }).toEqual({ event, command, sources: 1 })
  }
})

test('no hook name exists in both claude/hooks and shared/hooks', () => {
  const files = (dir: string) => readdirSync(join(root, dir)).filter((name) => statSync(join(root, dir, name)).isFile())
  const shared = new Set(files('shared/hooks'))
  expect(files('claude/hooks').filter((name) => shared.has(name))).toEqual([])
})

test('heavy checks queue through the shell prefix in a private slot directory that the Bash sandbox can write', () => {
  const { env, hooks, sandbox } = JSON.parse(readFileSync(join(root, 'claude/settings.json'), 'utf8')) as {
    env: Record<string, string>
    hooks: Record<string, Group[]>
    sandbox: { filesystem: { allowWrite: string[] } }
  }
  const prefix = env.CLAUDE_CODE_SHELL_PREFIX ?? ''
  expect(prefix).toMatch(/^\/(Users|home)\/[^/\s]+\/\.claude\/shell-prefix$/)
  expect(prefix.includes(' -')).toBe(false)
  const bash = hooks.PreToolUse!.filter((group) => group.matcher === 'Bash').flatMap((group) => group.hooks)
  expect(bash.map((hook) => hook.command)).toContain('$HOME/.claude/hooks/heavy-guard.sh')
  expect(env.HEAVY_DIR).toMatch(/^\/tmp\/claude-\d+\/heavy$/)
  expect(env.HEAVY_LOG?.startsWith(`${env.HEAVY_DIR}/`)).toBe(true)
  expect(sandbox.filesystem.allowWrite).toContain('/tmp')
  expect(env.CI).toBeUndefined()
  expect(env.VITEST_MAX_WORKERS).toBeUndefined()
})

test('the shell prefix wrapper target and its library exist in the repo layout and parse', () => {
  const target = join(root, 'claude/hooks/heavy-shell-prefix.sh')
  const lib = join(root, 'claude/hooks/lib/heavy.bash')
  expect(executable(target)).toBe(true)
  expect(existsSync(lib)).toBe(true)
  expect(readFileSync(target, 'utf8')).toContain('${BASH_SOURCE[0]%/*}/lib/heavy.bash')
  for (const file of [target, lib]) {
    const result = Bun.spawnSync(['/bin/bash', '-n', file])
    expect({ file, code: result.exitCode, err: result.stderr.toString() }).toEqual({ file, code: 0, err: '' })
  }
})

test('Codex shells share the heavy queue settings of Claude Code', () => {
  const { env } = JSON.parse(readFileSync(join(root, 'claude/settings.json'), 'utf8')) as { env: Record<string, string> }
  const config = Bun.TOML.parse(readFileSync(join(root, 'codex/config.harness.toml'), 'utf8')) as {
    shell_environment_policy: { set: Record<string, string> }
  }
  const names = ['HEAVY_DIR', 'HEAVY_LOG', 'HEAVY_TIMEOUT', 'HEAVY_ON_TIMEOUT']
  const pick = (vars: Record<string, string>) => Object.fromEntries(names.map((name) => [name, vars[name]]))
  expect(pick(env)).toEqual({
    HEAVY_DIR: expect.any(String),
    HEAVY_LOG: expect.any(String),
    HEAVY_TIMEOUT: '1800',
    HEAVY_ON_TIMEOUT: 'fail',
  })
  expect(pick(config.shell_environment_policy.set)).toEqual(pick(env))
})

test('SessionStart and SubagentStart run the session start hook, subagents only for the types that take the sphere text', () => {
  const { hooks } = JSON.parse(readFileSync(join(root, 'claude/settings.json'), 'utf8')) as {
    hooks: Record<string, Group[]>
  }
  const runsSessionStart = (group: Group) =>
    group.hooks.some((hook) => hook.command === '$HOME/.claude/hooks/session-start.sh')
  expect((hooks.SessionStart ?? []).some(runsSessionStart)).toBe(true)
  const matchers = (hooks.SubagentStart ?? []).filter(runsSessionStart).map((group) => new RegExp(`^(?:${group.matcher})$`))
  const types = ['general-purpose', 'lean', 'reviewer', 'Explore', 'Plan', 'fork']
  expect(types.filter((type) => matchers.some((matcher) => matcher.test(type)))).toEqual([
    'general-purpose',
    'lean',
    'reviewer',
  ])
})
