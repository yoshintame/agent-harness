import { afterAll, beforeAll, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const BIN = join(ROOT, 'shared/bin')
const HELPER = '.config/agent-github/credential-helper'

let sandbox: string
let covered: string
let uncovered: string

beforeAll(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'agent-gh-')))
  covered = join(sandbox, 'covered')
  uncovered = join(sandbox, 'uncovered')
  script('bin/gh', 'echo "${GH_TOKEN:-login} $*"')
  script(
    `home/${HELPER}`,
    '[ "$1" = get ] || exit 1\nread -r line\ncase "$line" in\n  path=personal/*) echo password=personal-token ;;\n  path=work-alpha/live*) echo excluded >&2; exit 1 ;;\n  path=work-alpha/*) echo password=alpha-token ;;\nesac',
  )
  mkdirSync(join(sandbox, 'empty-home'))
  clone(covered, 'git@github.com:personal/app.git')
  clone(uncovered, 'https://github.com/stranger/app.git')
})

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

function script(name: string, body: string): void {
  const path = join(sandbox, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/bash\n${body}\n`)
  chmodSync(path, 0o755)
}

function clone(path: string, url: string): void {
  Bun.spawnSync(['git', 'init', '-q', path])
  Bun.spawnSync(['git', '-C', path, 'remote', 'add', 'origin', url])
}

function gh(cwd: string, args: string[], env: Record<string, string> = {}) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(['gh', ...args], {
    cwd,
    env: { HOME: join(sandbox, 'home'), PATH: `${BIN}:${BIN}:${join(sandbox, 'bin')}:${process.env.PATH}`, ...env },
  })
  return { code: exitCode, out: stdout.toString().trim(), err: stderr.toString().trim() }
}

test.each<[string, string[]]>([
  ['personal-token', ['pr', 'list']],
  ['alpha-token', ['pr', 'list', '-R', 'work-alpha/app']],
  ['alpha-token', ['pr', 'list', '-Rwork-alpha/app']],
  ['alpha-token', ['pr', 'list', '--repo', 'github.com/work-alpha/app']],
  ['alpha-token', ['pr', 'list', '--repo=https://github.com/work-alpha/app']],
  ['alpha-token', ['pr', 'view', 'https://github.com/work-alpha/app/pull/1']],
  ['alpha-token', ['pr', 'view', 'https://github.com/personal/app/pull/1', '-R', 'work-alpha/app']],
  ['alpha-token', ['api', 'repos/work-alpha/app/pulls']],
  ['alpha-token', ['api', '-X', 'GET', '/repos/work-alpha/app/commits/abc/status']],
  ['personal-token', ['api', 'repos/{owner}/{repo}/pulls']],
  ['personal-token', ['pr', 'create', '--body', 'https://github.com/work-alpha/app/issues/1']],
  ['personal-token', ['pr', 'create', '--title', 'work-alpha/app: fix', '--body', 'see work-alpha/app']],
  ['personal-token', ['pr', 'create', '--title=work-alpha/app', '--body=work-alpha/app']],
  ['personal-token', ['search', 'repos', '--owner', 'work-alpha']],
  ['alpha-token', ['repo', 'view', 'work-alpha/app']],
  ['alpha-token', ['repo', 'view', '--json', 'name', '--jq', '.a/.b', 'work-alpha/app']],
  ['alpha-token', ['repo', 'clone', 'https://github.com/work-alpha/app', 'personal/copy']],
  ['alpha-token', ['repo', 'create', '--description', 'personal/text', 'work-alpha/app']],
  ['personal-token', ['repo', 'view', '--web']],
  ['alpha-token', ['project', 'view', '2', '--owner', 'work-alpha']],
  ['alpha-token', ['project', 'item-list', '2', '--owner=work-alpha']],
  ['login', ['pr', 'list', '-R', 'stranger/app']],
  ['login', ['repo', 'view', 'stranger/app']],
  ['login', ['project', 'view', '2', '--owner', 'stranger']],
  ['login', ['pr', 'list', '-R', 'example.com/personal/app']],
])('in a clone of a covered owner gh gets %s for %j', (token, args) => {
  expect(gh(covered, args)).toEqual({ code: 0, out: `${token} ${args.join(' ')}`, err: '' })
})

test('GH_REPO wins over the clone, and a repository without a token keeps the login', () => {
  expect(gh(uncovered, ['pr', 'list'], { GH_REPO: 'work-alpha/app' }).out).toBe('alpha-token pr list')
  expect(gh(uncovered, ['pr', 'list']).out).toBe('login pr list')
  expect(gh(sandbox, ['auth', 'status'])).toEqual({ code: 0, out: 'login auth status', err: '' })
})

test('for an excluded repository gh does not run, and gh auth always uses the login', () => {
  expect(gh(covered, ['pr', 'list', '-R', 'work-alpha/live'])).toEqual({ code: 1, out: '', err: 'excluded' })
  expect(gh(covered, ['auth', 'logout']).out).toBe('login auth logout')
})

test('without the credential helper every command runs with the login', () => {
  expect(gh(covered, ['pr', 'list'], { HOME: join(sandbox, 'empty-home') })).toEqual({ code: 0, out: 'login pr list', err: '' })
})

test('without GitHub CLI the wrapper says so', () => {
  const PATH = `${BIN}:/usr/bin:/bin`
  expect(gh(covered, ['pr', 'list'], { PATH })).toEqual({ code: 127, out: '', err: 'gh: GitHub CLI is not installed' })
})

test('Codex gets the same Git config as Claude Code', async () => {
  const { shell_environment_policy } = Bun.TOML.parse(await Bun.file(join(ROOT, 'codex/config.harness.toml')).text()) as {
    shell_environment_policy: { set: Record<string, string> }
  }
  const { env } = await Bun.file(join(ROOT, 'claude/settings.json')).json()
  expect(shell_environment_policy.set.GIT_CONFIG_GLOBAL).toBe(env.GIT_CONFIG_GLOBAL)
})
