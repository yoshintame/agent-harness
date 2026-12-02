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

test('every Claude hook under $HOME/.claude/hooks resolves to one executable harness hook', () => {
  const { hooks } = JSON.parse(readFileSync(join(root, 'claude/settings.json'), 'utf8')) as {
    hooks: Record<string, Group[]>
  }
  const prefix = '$HOME/.claude/hooks/'
  const names = commands(hooks)
    .filter((command) => command.startsWith(prefix))
    .map((command) => command.slice(prefix.length))
  expect(names.length).toBeGreaterThan(0)
  for (const name of names) {
    const sources = ['claude/hooks', 'shared/hooks'].filter((dir) => executable(join(root, dir, name)))
    expect({ name, sources: sources.length }).toEqual({ name, sources: 1 })
  }
})

test('no hook name exists in both claude/hooks and shared/hooks', () => {
  const files = (dir: string) => readdirSync(join(root, dir)).filter((name) => statSync(join(root, dir, name)).isFile())
  const shared = new Set(files('shared/hooks'))
  expect(files('claude/hooks').filter((name) => shared.has(name))).toEqual([])
})
