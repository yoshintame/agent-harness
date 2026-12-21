import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export interface Sandbox {
  root: string
  home: string
  bin: string
  env: NodeJS.ProcessEnv
  configPath: string
  cleanup(): void
}

const INHERITED_ENV_DENYLIST = /^(PASEO_|CLAUDE_CONFIG_DIR$|CODEX_HOME$|MISE_|XDG_|GIT_|HOME$|ANTHROPIC_|OPENAI_)/

export function createSandbox(prefix = 'paseo-run-generator-'): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  for (const dir of [home, bin, join(home, '.config'), join(home, '.local', 'state'), join(home, '.local', 'share'), join(home, '.cache')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n')
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !INHERITED_ENV_DENYLIST.test(key)))
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    PATH: [bin, dirname(process.execPath), ...(process.env.PATH ?? '').split(':').filter((entry) => !entry.endsWith('/mise/shims'))].join(':'),
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    MISE_TRUSTED_CONFIG_PATHS: join(root, 'work'),
    MISE_YES: '1',
  }
  const configPath = join(home, '.config', 'paseo-run-generator', 'config.json')

  return { root, home, bin, env, configPath, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

interface WriteFilesInput {
  dir: string
  files: Record<string, string>
}

export function writeFiles({ dir, files }: WriteFilesInput): void {
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
}

interface GitInput {
  cwd: string
  env: NodeJS.ProcessEnv
  args: string[]
}

export function git({ cwd, env, args }: GitInput): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

interface CreateRepoInput {
  sandbox: Sandbox
  name: string
  files: Record<string, string>
}

export function createRepo({ sandbox, name, files }: CreateRepoInput): string {
  const dir = join(sandbox.root, 'work', name)
  mkdirSync(dir, { recursive: true })
  writeFiles({ dir, files })
  git({ cwd: dir, env: sandbox.env, args: ['init', '-q'] })
  git({ cwd: dir, env: sandbox.env, args: ['add', '-A'] })
  git({ cwd: dir, env: sandbox.env, args: ['commit', '-q', '-m', 'init'] })
  return dir
}

interface WriteConfigInput {
  sandbox: Sandbox
  config: unknown
}

export function writeConfig({ sandbox, config }: WriteConfigInput): void {
  mkdirSync(dirname(sandbox.configPath), { recursive: true })
  writeFileSync(sandbox.configPath, JSON.stringify(config, null, 2))
}

interface FakeMiseInput {
  sandbox: Sandbox
  script: string
}

export function installFakeMise({ sandbox, script }: FakeMiseInput): void {
  const file = join(sandbox.bin, 'mise')
  writeFileSync(file, `#!/bin/sh\n${script}\n`)
  chmodSync(file, 0o755)
}

export function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
}

export const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')

interface RunCliInput {
  sandbox: Sandbox
  args: string[]
  cwd?: string
}

export interface CliRun {
  status: number
  stdout: string
  stderr: string
}

export function runCli({ sandbox, args, cwd = sandbox.root }: RunCliInput): CliRun {
  const result = Bun.spawnSync(['bun', CLI, ...args], { cwd, env: sandbox.env, stdout: 'pipe', stderr: 'pipe' })
  return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

export const PACKAGE_JSON = JSON.stringify({
  name: 'fixture-app',
  private: true,
  scripts: { dev: 'bun server.ts', build: 'echo build', test: 'echo test', pretest: 'echo pre', postinstall: 'echo post' },
})

export const MISE_TOML = `[tasks.dev]
run = "bun server.ts"
description = "Serve the fixture"

[tasks.lint]
run = "echo lint"

[tasks.secret]
run = "echo hidden"
hide = true
`
