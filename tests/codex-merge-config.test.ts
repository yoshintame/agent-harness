import { afterAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

setDefaultTimeout(60_000)
const root = join(import.meta.dir, '..')
const source = join(root, 'codex/config.harness.toml')
const tmp = mkdtempSync(join(tmpdir(), 'codex-merge-config-test-'))
let config: string
let cases = 0

const USER = `# my notes
model = "gpt-mine"
approval_policy = "never"

[shell_environment_policy]
inherit = "core"

[shell_environment_policy.set]
HEAVY_DIR = "/old"

[features]
goals = true
memories = true

[projects."/Users/someone/repo"]
trust_level = "trusted"

[mcp_servers.mine]
command = "/opt/tool"
`

function merge() {
  const script = join(root, 'nix/home/codex/merge-config.py')
  const result = Bun.spawnSync(['uv', 'run', '--quiet', '--no-project', '--with', 'tomlkit==0.14.0', 'python', script, source, config])
  return { code: result.exitCode, stderr: result.stderr.toString() }
}

const text = (path: string) => readFileSync(path, 'utf8')
const toml = (path: string) => Bun.TOML.parse(text(path)) as Record<string, any>

beforeEach(() => {
  config = join(tmp, `config-${cases++}.toml`)
})
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

test('a link becomes a private regular file with harness keys set and user data kept', () => {
  const target = `${config}.target`
  writeFileSync(target, USER)
  symlinkSync(target, config)
  expect(merge()).toEqual({ code: 0, stderr: '' })

  const { features, shell_environment_policy, ...harness } = toml(source)
  expect(features).toEqual({ memories: false })
  expect(toml(config)).toEqual({
    ...harness,
    features: { goals: true, memories: false },
    shell_environment_policy: { inherit: 'core', ...shell_environment_policy },
    model: 'gpt-mine',
    projects: { '/Users/someone/repo': { trust_level: 'trusted' } },
    mcp_servers: { mine: { command: '/opt/tool' } },
  })
  expect(text(config)).toStartWith('# my notes\n')
  expect(lstatSync(config).isFile()).toBe(true)
  expect(statSync(config).mode & 0o777).toBe(0o600)
  expect([text(target), text(`${config}.bak`)]).toEqual([USER, USER])

  const before = statSync(config).ino
  expect(merge().code).toBe(0)
  expect(statSync(config).ino).toBe(before)
})

test('invalid TOML and a dangling link fail without writing', () => {
  writeFileSync(config, 'broken = [')
  expect(merge()).toEqual({ code: 1, stderr: expect.stringContaining('error: cannot read') })
  expect(text(config)).toBe('broken = [')
  rmSync(config)
  symlinkSync(`${config}.absent`, config)
  expect(merge()).toEqual({ code: 1, stderr: expect.stringContaining('error: cannot read') })
  expect(lstatSync(config).isSymbolicLink()).toBe(true)
  expect(existsSync(`${config}.bak`)).toBe(false)
})
