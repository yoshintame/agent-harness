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
  script('bin/gh', 'echo "${GH_TOKEN:-login} $*"')
  script(
    `home/${HELPER}`,
    '[ "$1" = get ] || exit 1\nread -r line\ncase "$line" in\n  path=personal/*) echo password=personal-token ;;\n  path=work-alpha/live*) echo excluded >&2; exit 1 ;;\n  path=work-alpha | path=work-alpha/*) echo password=alpha-token ;;\nesac',
  )
  mkdirSync(join(sandbox, 'empty-home'))
  writeFileSync(join(sandbox, 'home/.gitconfig'), '[url "git@github.com:"]\n\tinsteadOf = gh:\n')
  covered = clone({ origin: 'git@github.com:personal/app.git' })
  uncovered = clone({ origin: 'https://github.com/stranger/app.git' })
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

function clone(remotes: Record<string, string>, resolved: Record<string, string> = {}): string {
  const path = mkdtempSync(join(sandbox, 'clone-'))
  Bun.spawnSync(['git', 'init', '-q', path])
  for (const [name, url] of Object.entries(remotes)) Bun.spawnSync(['git', '-C', path, 'remote', 'add', name, url])
  for (const [name, value] of Object.entries(resolved)) Bun.spawnSync(['git', '-C', path, 'config', `remote.${name}.gh-resolved`, value])
  return path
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
  ['personal-token', ['pr', 'close', '5', '-c', 'https://github.com/work-alpha/app/issues/1']],
  ['personal-token', ['release', 'create', 'v1', '--notes', 'https://github.com/work-alpha/app']],
  ['alpha-token', ['pr', 'merge', '5', '-d', '-R', 'work-alpha/app']],
  ['alpha-token', ['pr', 'merge', '5', '-d', '--repo=work-alpha/app']],
  ['alpha-token', ['pr', 'create', '-dR', 'work-alpha/app']],
  ['personal-token', ['release', 'create', 'v1', '-nRefs work-alpha/app']],
  ['personal-token', ['pr', 'create', '--body', 'see --repo', 'work-alpha/app']],
  ['alpha-token', ['pr', 'list', '-R=work-alpha/app']],
  ['alpha-token', ['api', 'https://api.github.com/repos/work-alpha/app/pulls']],
  ['alpha-token', ['api', '--paginate', 'repos/work-alpha/app/pulls']],
  ['personal-token', ['api', 'graphql', '-F', 'owner={owner}', '-f', 'query=query']],
  ['personal-token', ['secret', 'list']],
  ['alpha-token', ['search', 'prs', '--repo', 'work-alpha/app']],
  ['alpha-token', ['repo', 'list', 'work-alpha']],
  ['alpha-token', ['repo', 'list', '--limit', '5', 'work-alpha']],
  ['login', ['repo', 'list', '--limit', '5']],
  ['login', ['repo', 'create', 'app', '--private']],
  ['login', ['search', 'repos', '--owner', 'work-alpha']],
  ['login', ['secret', 'list', '--org', 'work-alpha']],
  ['login', ['gist', 'create', 'file']],
  ['login', ['status']],
  ['login', ['api', 'user']],
  ['login', ['project', 'list']],
  ['login', ['extension', 'list']],
  ['personal-token', ['repo']],
  ['personal-token', ['browse']],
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

test.each<[string, Record<string, string>, Record<string, string>?]>([
  ['alpha-token', { origin: 'https://github.com/personal/app', upstream: 'https://github.com/work-alpha/app' }],
  ['alpha-token', { origin: 'https://github.com/personal/app', github: 'https://github.com/work-alpha/app' }],
  ['alpha-token', { github: 'https://github.com/personal/app', upstream: 'https://github.com/work-alpha/app' }],
  ['personal-token', { backup: 'https://github.com/work-alpha/app', origin: 'https://github.com/personal/app' }],
  ['personal-token', { origin: 'https://github.com/personal/app', upstream: 'https://github.com/work-alpha/app' }, { origin: 'base' }],
  ['alpha-token', { origin: 'https://github.com/personal/app' }, { origin: 'work-alpha/app' }],
  ['alpha-token', { work: 'https://github.com/work-alpha/app' }],
  ['alpha-token', { origin: 'https://gitlab.com/personal/app', work: 'https://github.com/work-alpha/app' }],
  ['alpha-token', { origin: 'gh:work-alpha/app' }],
  ['alpha-token', { origin: 'ssh://git@github.com/work-alpha/app.git' }],
  ['alpha-token', { origin: 'ssh://git@ssh.github.com:443/work-alpha/app.git' }],
  ['alpha-token', { origin: 'https://user@github.com/work-alpha/app.git' }],
  ['login', { origin: 'https://gitlab.com/personal/app' }],
  ['login', { origin: '/tmp/github.com/app' }],
  ['login', {}],
])('without an explicit repository gh gets %s for the remotes %j', (token, remotes, resolved = {}) => {
  expect(gh(clone(remotes, resolved), ['pr', 'list'])).toEqual({ code: 0, out: `${token} pr list`, err: '' })
})

test('a GitHub remote without a readable owner stops the command instead of using the login', () => {
  const broken = clone({ origin: 'https://github.com/app' })
  expect(gh(broken, ['pr', 'list'])).toEqual({
    code: 1,
    out: '',
    err: 'gh: cannot tell the owner of https://github.com/app, name the repository with -R OWNER/REPO',
  })
  expect(gh(broken, ['pr', 'list', '-R', 'work-alpha/app']).out).toBe('alpha-token pr list -R work-alpha/app')
  expect(gh(broken, ['status']).out).toBe('login status')
})

test('GH_REPO wins over the clone, and a repository without a token keeps the login', () => {
  expect(gh(uncovered, ['pr', 'list'], { GH_REPO: 'work-alpha/app' }).out).toBe('alpha-token pr list')
  expect(gh(uncovered, ['pr', 'list']).out).toBe('login pr list')
  expect(gh(sandbox, ['auth', 'status'])).toEqual({ code: 0, out: 'login auth status', err: '' })
})

test('for an excluded repository gh does not run, and gh auth always uses the login', () => {
  expect(gh(covered, ['pr', 'list', '-R', 'work-alpha/live'])).toEqual({ code: 1, out: '', err: 'excluded' })
  for (const args of [['pr', 'merge', '5', '-d', '-R', 'work-alpha/live'], ['repo', 'view', 'work-alpha/live']])
    expect(gh(uncovered, args)).toEqual({ code: 1, out: '', err: 'excluded' })
  expect(gh(clone({ work: 'gh:work-alpha/live' }), ['pr', 'list']).err).toBe('excluded')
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
