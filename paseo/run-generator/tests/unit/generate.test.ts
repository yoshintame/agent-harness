import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { addLocalExclude } from '../../src/git'
import { STATE_KEY } from '../../src/plan'
import { CLI, createRepo, createSandbox, git, installFakeMise, MISE_TOML, PACKAGE_JSON, readJson, runCli, type Sandbox, writeConfig, writeFiles } from '../fixtures'

let sandbox: Sandbox

afterEach(() => sandbox?.cleanup())

interface SetupInput {
  files: Record<string, string>
  project?: Record<string, unknown>
  config?: Record<string, unknown>
}

function setup({ files, project = {}, config = {} }: SetupInput): string {
  sandbox = createSandbox()
  const dir = createRepo({ sandbox, name: 'app', files })
  writeConfig({ sandbox, config: { ...config, projects: [{ path: dir, ...project }] } })
  return dir
}

function generate(...args: string[]) {
  return runCli({ sandbox, args: ['generate', '--config', sandbox.configPath, ...args] })
}

function scriptsOf(dir: string): Record<string, unknown> {
  return readJson(join(dir, 'paseo.json')).scripts as Record<string, unknown>
}

function excludeOf(dir: string): string {
  return readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8')
}

const SETUP_OFF = { worktreeSetup: false }

describe('generate', () => {
  test('package scripts only', () => {
    const dir = setup({ files: { 'package.json': PACKAGE_JSON, 'bun.lock': '' }, project: { ...SETUP_OFF, sources: ['package'] } })
    const run = generate(dir)

    expect(run.status).toBe(0)
    expect(scriptsOf(dir)).toEqual({
      build: { command: 'bun run build' },
      dev: { type: 'service', command: 'env PORT="$PASEO_PORT" bun run dev' },
      test: { command: 'bun run test' },
    })
    expect(readJson(join(dir, 'paseo.json')).worktree).toBeUndefined()
  })

  test('mise tasks only, through real mise', () => {
    const dir = setup({ files: { 'mise.toml': MISE_TOML, 'package.json': PACKAGE_JSON }, project: { ...SETUP_OFF, sources: ['mise'] } })
    const run = generate(dir)

    expect(run.status).toBe(0)
    expect(scriptsOf(dir)).toEqual({
      dev: { type: 'service', command: 'env PORT="$PASEO_PORT" mise run dev' },
      lint: { command: 'mise run lint' },
    })
  })

  test('package scripts and mise tasks together resolve the shared name by source', () => {
    const dir = setup({
      files: { 'mise.toml': MISE_TOML, 'package.json': PACKAGE_JSON, 'bun.lock': '' },
      project: { ...SETUP_OFF, services: { 'mise:dev': { portEnv: ['MISE_DEV_PORT'] } } },
    })
    const run = generate(dir)

    expect(run.status).toBe(0)
    expect(scriptsOf(dir)).toEqual({
      build: { command: 'bun run build' },
      lint: { command: 'mise run lint' },
      'mise:dev': { type: 'service', command: 'env MISE_DEV_PORT="$PASEO_PORT" mise run dev' },
      'package:dev': { type: 'service', command: 'env PORT="$PASEO_PORT" bun run dev' },
      test: { command: 'bun run test' },
    })
  })

  test('the generated file is excluded locally once and leaves the work tree clean', () => {
    const dir = setup({ files: { 'package.json': PACKAGE_JSON }, project: SETUP_OFF })
    generate(dir)
    const first = readFileSync(join(dir, 'paseo.json'), 'utf8')
    const second = generate(dir)

    expect(second.stdout.split('\n')[0]).toBe(`${dir}: unchanged`)
    expect(readFileSync(join(dir, 'paseo.json'), 'utf8')).toBe(first)
    expect(excludeOf(dir).split('\n').filter((line) => line === '/paseo.json')).toEqual(['/paseo.json'])
    expect(git({ cwd: dir, env: sandbox.env, args: ['status', '--porcelain'] })).toBe('')
  })

  test('a paseo.json already ignored by .gitignore gets no exclude line', () => {
    const dir = setup({ files: { 'package.json': PACKAGE_JSON, '.gitignore': 'paseo.json\n' }, project: SETUP_OFF })
    generate(dir)

    expect(excludeOf(dir)).not.toContain('/paseo.json')
    expect(existsSync(join(dir, 'paseo.json'))).toBe(true)
  })

  test('a tracked paseo.json is left untouched', () => {
    const tracked = `${JSON.stringify({ scripts: { team: { command: 'make team' } } }, null, 2)}\n`
    const dir = setup({ files: { 'package.json': PACKAGE_JSON, 'paseo.json': tracked }, project: SETUP_OFF })
    const run = generate(dir)

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('skipped-tracked')
    expect(readFileSync(join(dir, 'paseo.json'), 'utf8')).toBe(tracked)
    expect(excludeOf(dir)).not.toContain('/paseo.json')
  })

  test('manual entries and hand edits survive a regeneration after the sources change', () => {
    const dir = setup({ files: { 'package.json': PACKAGE_JSON }, project: SETUP_OFF })
    generate(dir)
    const file = join(dir, 'paseo.json')
    const config = readJson(file) as { scripts: Record<string, unknown> }
    config.scripts.dev = { type: 'service', command: 'npm run dev -- --host', port: 4000 }
    config.scripts.db = { type: 'service', command: 'docker compose up db' }
    writeFileSync(file, JSON.stringify(config, null, 2))
    writeFiles({ dir, files: { 'package.json': JSON.stringify({ scripts: { dev: 'x', test: 'y', e2e: 'z' } }) } })
    generate(dir)

    expect(scriptsOf(dir)).toEqual({
      dev: { type: 'service', command: 'npm run dev -- --host', port: 4000 },
      test: { command: 'npm run test' },
      db: { type: 'service', command: 'docker compose up db' },
      e2e: { command: 'npm run e2e' },
    })
  })

  test('a mise failure keeps the mise entries from the previous run', () => {
    const dir = setup({ files: { 'mise.toml': MISE_TOML }, project: SETUP_OFF })
    generate(dir)
    installFakeMise({ sandbox, script: 'echo "mise exploded" >&2; exit 3' })
    const run = generate(dir)

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('warning: mise source skipped: mise tasks ls exited with 3: mise exploded')
    expect(Object.keys(scriptsOf(dir))).toEqual(['dev', 'lint'])
  })

  test('an untrusted project is refused and nothing is written', () => {
    setup({ files: { 'package.json': PACKAGE_JSON } })
    const other = createRepo({ sandbox, name: 'other', files: { 'package.json': PACKAGE_JSON } })
    const run = generate(other)

    expect(run.status).toBe(1)
    expect(run.stdout).toContain('is not a trusted project')
    expect(existsSync(join(other, 'paseo.json'))).toBe(false)
  })

  test('invalid JSON and a symlinked paseo.json are refused and left as they are', () => {
    const dir = setup({ files: { 'package.json': PACKAGE_JSON }, project: SETUP_OFF })
    writeFileSync(join(dir, 'paseo.json'), '{ broken')
    const broken = generate(dir)
    expect(broken.status).toBe(1)
    expect(readFileSync(join(dir, 'paseo.json'), 'utf8')).toBe('{ broken')

    writeFileSync(join(sandbox.root, 'elsewhere.json'), '{}')
    Bun.spawnSync(['rm', join(dir, 'paseo.json')])
    symlinkSync(join(sandbox.root, 'elsewhere.json'), join(dir, 'paseo.json'))
    const linked = generate(dir)
    expect(linked.status).toBe(1)
    expect(linked.stdout).toContain('is a symlink')
    expect(readFileSync(join(sandbox.root, 'elsewhere.json'), 'utf8')).toBe('{}')
  })

  test('--dry-run prints the plan and writes nothing', () => {
    const dir = setup({ files: { 'package.json': PACKAGE_JSON }, project: SETUP_OFF })
    const run = generate('--dry-run', dir)

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('"command": "npm run build"')
    expect(existsSync(join(dir, 'paseo.json'))).toBe(false)
    expect(excludeOf(dir)).not.toContain('/paseo.json')
  })

  test('--all generates every trusted project; a subdirectory resolves to its repo root', () => {
    sandbox = createSandbox()
    const first = createRepo({ sandbox, name: 'one', files: { 'package.json': PACKAGE_JSON, 'src/index.ts': '' } })
    const second = createRepo({ sandbox, name: 'two', files: { 'mise.toml': MISE_TOML } })
    writeConfig({ sandbox, config: { projects: [{ path: first, ...SETUP_OFF }, { path: second, ...SETUP_OFF }] } })

    expect(runCli({ sandbox, args: ['generate', '--config', sandbox.configPath, '--all'] }).status).toBe(0)
    expect(Object.keys(scriptsOf(first))).toEqual(['build', 'dev', 'test'])
    expect(Object.keys(scriptsOf(second))).toEqual(['dev', 'lint'])

    Bun.spawnSync(['rm', join(first, 'paseo.json')])
    expect(runCli({ sandbox, args: ['generate', '--config', sandbox.configPath], cwd: join(first, 'src') }).status).toBe(0)
    expect(existsSync(join(first, 'paseo.json'))).toBe(true)
  })

  test('a source listed twice is a config error, not doubled candidates', () => {
    const dir = setup({ files: { 'package.json': PACKAGE_JSON }, project: { sources: ['package', 'mise', 'package'] } })
    const run = generate(dir)

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('sources must not repeat a source')
    expect(existsSync(join(dir, 'paseo.json'))).toBe(false)
  })

  test('--json reports script and setup changes as tagged shapes', () => {
    const dir = setup({ files: { 'package.json': JSON.stringify({ scripts: { dev: 'x' } }) } })
    const run = generate('--json', dir)
    const [attempt] = JSON.parse(run.stdout) as { result: { changes: unknown[] } }[]

    expect(attempt?.result.changes).toEqual([
      { target: 'script', kind: 'added', key: 'package:dev', script: 'dev' },
      { target: 'setup', kind: 'added' },
    ])
  })

  test('a ~/ project path expands against HOME', () => {
    sandbox = createSandbox()
    const dir = createRepo({ sandbox, name: 'app', files: { 'package.json': PACKAGE_JSON } })
    writeConfig({ sandbox, config: { projects: [{ path: `~/../work/app`, ...SETUP_OFF }] } })

    expect(generate(dir).status).toBe(0)
  })
})

describe('local git exclude', () => {
  test('adds the pattern once, on its own line after content without a trailing newline', () => {
    sandbox = createSandbox()
    const dir = createRepo({ sandbox, name: 'app', files: { 'a.txt': 'a' } })
    writeFileSync(join(dir, '.git', 'info', 'exclude'), '# local\n*.log')
    addLocalExclude({ root: dir, file: 'paseo.json' })
    addLocalExclude({ root: dir, file: 'paseo.json' })

    expect(excludeOf(dir)).toBe('# local\n*.log\n/paseo.json\n')
  })

  test('a linked worktree writes to the shared exclude file of the repository', () => {
    sandbox = createSandbox()
    const dir = createRepo({ sandbox, name: 'app', files: { 'a.txt': 'a' } })
    const worktree = join(sandbox.root, 'work', 'app.linked')
    git({ cwd: dir, env: sandbox.env, args: ['worktree', 'add', '-q', '-b', 'linked', worktree] })

    expect(addLocalExclude({ root: worktree, file: 'paseo.json' })).toBe(join(dir, '.git', 'info', 'exclude'))
  })
})

describe('worktree provisioning', () => {
  function setupWithManualEntry(): string {
    const dir = setup({ files: { 'package.json': PACKAGE_JSON } })
    generate(dir)
    const file = join(dir, 'paseo.json')
    const config = readJson(file) as { scripts: Record<string, unknown> }
    config.scripts.db = { type: 'service', command: 'docker compose up db' }
    writeFileSync(file, JSON.stringify(config, null, 2))
    return dir
  }

  function addWorktree(dir: string, branch: string): string {
    const worktree = join(sandbox.root, 'work', `app.${branch}`)
    git({ cwd: dir, env: sandbox.env, args: ['worktree', 'add', '-q', '-b', branch, worktree] })
    return worktree
  }

  function provision(...args: string[]) {
    return runCli({ sandbox, args: ['provision', '--config', sandbox.configPath, ...args] })
  }

  test('provision --dry-run prints exactly what provision then writes, manual changes and deletions included', () => {
    const dir = setupWithManualEntry()
    const file = join(dir, 'paseo.json')
    const config = readJson(file) as { scripts: Record<string, unknown>; worktree: { setup: string[] } }
    delete config.scripts.test
    config.scripts.build = { command: 'npm run build -- --watch' }
    config.worktree.setup.unshift('bun install')
    writeFileSync(file, JSON.stringify(config, null, 2))
    generate(dir)
    const mainConfig = readFileSync(file, 'utf8')
    const worktree = addWorktree(dir, 'dry')

    const dry = provision('--dry-run', '--json', worktree)
    expect(dry.status).toBe(0)
    expect(existsSync(join(worktree, 'paseo.json'))).toBe(false)
    const [planned] = JSON.parse(dry.stdout) as { ok: true; result: { seeded: boolean; outcome: string; config: Record<string, unknown> } }[]

    const real = provision('--json', worktree)
    expect(real.status).toBe(0)
    const [written] = JSON.parse(real.stdout) as { ok: true; result: { seeded: boolean; outcome: string; changes: unknown[] } }[]
    expect(planned?.result.seeded).toBe(true)
    expect(planned?.result.outcome).toBe('dry-run')
    expect(written?.result.seeded).toBe(true)
    expect(written?.result.outcome).toBe('written')
    expect(readJson(join(worktree, 'paseo.json'))).toEqual(planned?.result.config ?? {})
    expect(readFileSync(join(worktree, 'paseo.json'), 'utf8')).toBe(mainConfig)
    expect(scriptsOf(worktree)).toEqual({
      build: { command: 'npm run build -- --watch' },
      dev: { type: 'service', command: 'env PORT="$PASEO_PORT" npm run dev' },
      db: { type: 'service', command: 'docker compose up db' },
    })
    expect((readJson(join(worktree, 'paseo.json')).worktree as { setup: string[] }).setup[0]).toBe('bun install')
    expect(written?.result.changes).toEqual([{ target: 'script', kind: 'unchanged', key: 'package:dev', script: 'dev' }])
    expect((readJson(join(worktree, 'paseo.json'))[STATE_KEY] as { detached: string[] }).detached).toEqual(['package:build', 'package:test'])
  })

  test('an invalid seed fails before anything is written and the next provision seeds again', () => {
    const dir = setupWithManualEntry()
    const valid = readFileSync(join(dir, 'paseo.json'), 'utf8')
    writeFileSync(join(dir, 'paseo.json'), '{ "scripts": [')
    const worktree = addWorktree(dir, 'broken')

    const failed = provision(worktree)
    expect(failed.status).toBe(1)
    expect(failed.stdout).toContain('is not valid JSON')
    expect(existsSync(join(worktree, 'paseo.json'))).toBe(false)

    writeFileSync(join(dir, 'paseo.json'), JSON.stringify({ scripts: [] }))
    const wrongShape = provision(worktree)
    expect(wrongShape.status).toBe(1)
    expect(wrongShape.stdout).toContain('paseo.json field "scripts" must be an object')
    expect(existsSync(join(worktree, 'paseo.json'))).toBe(false)

    writeFileSync(join(dir, 'paseo.json'), valid)
    const retried = provision(worktree)
    expect(retried.status).toBe(0)
    expect(retried.stdout).toContain('(seeded from the main checkout)')
    expect(Object.keys(scriptsOf(worktree))).toEqual(['build', 'dev', 'test', 'db'])
  })

  test('a tracked paseo.json of the main checkout is not a seed for a branch without it', () => {
    const tracked = `${JSON.stringify({ scripts: { team: { command: 'make team' } } })}\n`
    const dir = setup({ files: { 'package.json': PACKAGE_JSON, 'paseo.json': tracked } })
    git({ cwd: dir, env: sandbox.env, args: ['checkout', '-q', '-b', 'no-config'] })
    git({ cwd: dir, env: sandbox.env, args: ['rm', '-q', 'paseo.json'] })
    git({ cwd: dir, env: sandbox.env, args: ['commit', '-q', '-m', 'drop paseo.json'] })
    git({ cwd: dir, env: sandbox.env, args: ['checkout', '-q', 'main'] })
    const worktree = join(sandbox.root, 'work', 'app.no-config')
    git({ cwd: dir, env: sandbox.env, args: ['worktree', 'add', '-q', worktree, 'no-config'] })
    const run = provision(worktree)

    expect(run.status).toBe(0)
    expect(run.stdout).not.toContain('seeded')
    expect(Object.keys(scriptsOf(worktree))).toEqual(['build', 'dev', 'test'])
  })

  test('a symlinked seed is refused like a symlinked target and nothing is written', () => {
    const dir = setupWithManualEntry()
    const outside = join(sandbox.root, 'outside.json')
    writeFileSync(outside, readFileSync(join(dir, 'paseo.json'), 'utf8'))
    Bun.spawnSync(['rm', join(dir, 'paseo.json')])
    symlinkSync(outside, join(dir, 'paseo.json'))
    const worktree = addWorktree(dir, 'linked')
    const run = provision(worktree)

    expect(run.status).toBe(1)
    expect(run.stdout).toContain(`${join(dir, 'paseo.json')} is a symlink`)
    expect(existsSync(join(worktree, 'paseo.json'))).toBe(false)
  })

  test('a dangling paseo.json symlink in the worktree is refused, not seeded over', () => {
    const dir = setupWithManualEntry()
    const worktree = addWorktree(dir, 'dangling')
    symlinkSync(join(sandbox.root, 'missing.json'), join(worktree, 'paseo.json'))
    const run = provision(worktree)

    expect(run.status).toBe(1)
    expect(run.stdout).toContain(`${join(worktree, 'paseo.json')} is a symlink`)
    expect(existsSync(join(sandbox.root, 'missing.json'))).toBe(false)
  })

  test('the generated setup step provisions a git worktree with manual entries and its own scripts', () => {
    const dir = setupWithManualEntry()
    const worktree = join(sandbox.root, 'work', 'app.feature')
    git({ cwd: dir, env: sandbox.env, args: ['worktree', 'add', '-q', '-b', 'feature', worktree] })
    writeFiles({ dir: worktree, files: { 'package.json': JSON.stringify({ scripts: { dev: 'x', storybook: 'y' } }) } })
    const setupCommands = (readJson(join(dir, 'paseo.json')).worktree as { setup: string[] }).setup

    expect(setupCommands).toEqual([`bun ${CLI} provision --config ${sandbox.configPath} "$PASEO_WORKTREE_PATH"`])
    const result = Bun.spawnSync(['sh', '-c', setupCommands[0] ?? ''], { cwd: worktree, env: { ...sandbox.env, PASEO_WORKTREE_PATH: worktree }, stdout: 'pipe', stderr: 'pipe' })
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).toContain('(seeded from the main checkout)')
    expect(scriptsOf(worktree)).toEqual({
      dev: { type: 'service', command: 'env PORT="$PASEO_PORT" npm run dev' },
      db: { type: 'service', command: 'docker compose up db' },
      storybook: { type: 'service', command: 'env PORT="$PASEO_PORT" npm run storybook' },
    })
    expect(git({ cwd: worktree, env: sandbox.env, args: ['status', '--porcelain'] })).toBe('M package.json')
  })

  test('a worktree that already has paseo.json is merged, not reseeded', () => {
    const dir = setupWithManualEntry()
    const worktree = join(sandbox.root, 'work', 'app.copy')
    git({ cwd: dir, env: sandbox.env, args: ['worktree', 'add', '-q', '-b', 'copy', worktree] })
    writeFileSync(join(worktree, 'paseo.json'), JSON.stringify({ scripts: { only: { command: 'echo only' } } }))
    const run = runCli({ sandbox, args: ['provision', '--config', sandbox.configPath, worktree] })

    expect(run.status).toBe(0)
    expect(run.stdout).not.toContain('seeded')
    expect(Object.keys(scriptsOf(worktree))).toEqual(['only', 'build', 'dev', 'test'])
  })

  test('a worktree of a repo with a tracked paseo.json is not provisioned', () => {
    const tracked = `${JSON.stringify({ scripts: { team: { command: 'make team' } } })}\n`
    const dir = setup({ files: { 'package.json': PACKAGE_JSON, 'paseo.json': tracked } })
    const worktree = join(sandbox.root, 'work', 'app.tracked')
    git({ cwd: dir, env: sandbox.env, args: ['worktree', 'add', '-q', '-b', 'tracked', worktree] })
    const run = runCli({ sandbox, args: ['provision', '--config', sandbox.configPath, worktree] })

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('skipped-tracked')
    expect(readFileSync(join(worktree, 'paseo.json'), 'utf8')).toBe(tracked)
  })

  test('worktrunk creates an external worktree and an explicit provision command fills it', () => {
    const dir = setupWithManualEntry()
    const created = Bun.spawnSync(
      ['wt', 'switch', '--create', 'wt-feature', '--no-cd', '--yes', '-x', 'bun', '--', CLI, 'provision', '--config', sandbox.configPath, '{{ worktree_path }}'],
      { cwd: dir, env: sandbox.env, stdout: 'pipe', stderr: 'pipe' },
    )
    expect(created.exitCode, created.stderr.toString()).toBe(0)
    const worktree = git({ cwd: dir, env: sandbox.env, args: ['worktree', 'list', '--porcelain'] })
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length))
      .find((path) => path !== dir)

    expect(worktree).toBeDefined()
    expect(Object.keys(scriptsOf(worktree ?? ''))).toEqual(['build', 'dev', 'test', 'db'])
    expect(readJson(join(worktree ?? '', 'paseo.json'))[STATE_KEY]).toEqual(readJson(join(dir, 'paseo.json'))[STATE_KEY])
    expect(git({ cwd: worktree ?? '', env: sandbox.env, args: ['status', '--porcelain'] })).toBe('')
  })
})

describe('cli', () => {
  test('usage without a command exits 2, --help exits 0', () => {
    sandbox = createSandbox()

    expect(runCli({ sandbox, args: [] }).status).toBe(2)
    const help = runCli({ sandbox, args: ['--help'] })
    expect(help.status).toBe(0)
    expect(help.stdout).toContain('provision <worktree>')
    const commandHelp = runCli({ sandbox, args: ['generate', '--help'] })
    expect(commandHelp.status).toBe(0)
    expect(commandHelp.stdout).toBe(help.stdout)
  })

  test('a missing config is reported without a stack trace', () => {
    sandbox = createSandbox()
    const run = runCli({ sandbox, args: ['generate'] })

    expect(run.status).toBe(1)
    expect(run.stderr).toBe(`error: cannot read generator config ${sandbox.configPath}: ENOENT: no such file or directory, open '${sandbox.configPath}'\n`)
  })
})
