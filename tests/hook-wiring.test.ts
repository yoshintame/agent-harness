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
