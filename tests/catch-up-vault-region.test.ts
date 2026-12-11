import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const script = resolve(import.meta.dir, '..', '.apm', 'skills', 'catch-up', 'scripts', 'vault-region.ts')
const vaultTypesModules =
  process.env.CATCH_UP_VAULT_TYPES_NODE_MODULES ??
  join(homedir(), 'Development', 'work', 'senate', 'senate@docs', 'vault', 'node_modules')
const hasVaultTypes = existsSync(join(vaultTypesModules, 'vault-types', 'package.json'))

let root: string
let vault: string
let reports: string
let env: Record<string, string>

const committed = '2026-11-01T12:00:00+00:00'
const oldMtime = new Date('2026-10-01T09:00:00Z')

function git(...args: string[]): string {
  const res = Bun.spawnSync(['git', '-C', root, ...args], { env })
  if (res.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr.toString()}`)
  return res.stdout.toString().trim()
}

function note(rel: string, content: string) {
  const file = join(vault, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  utimesSync(file, oldMtime, oldMtime)
}

function run(...args: string[]) {
  const res = Bun.spawnSync(['bun', script, '--vault', vault, ...args], { env })
  return { code: res.exitCode, out: report(res.stdout.toString()), err: res.stderr.toString() }
}

function report(stdout: string): string {
  if (stdout === '') return ''
  expect(stdout).toMatch(new RegExp(`^${reports}/catch-up-vault-[0-9a-f]{12}\\.md\n$`))
  return readFileSync(stdout.trimEnd(), 'utf8')
}

function section(out: string, heading: string): string[] {
  const start = out.indexOf(`## ${heading}\n`)
  const end = out.indexOf('\n## ', start + 1)
  return out
    .slice(start, end === -1 ? undefined : end)
    .split('\n')
    .slice(1)
    .filter((l) => l.length > 0)
}

describe.skipIf(!hasVaultTypes)('vault-region', () => {
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'catch-up-vault-region-')))
    vault = join(root, 'v')
    reports = realpathSync(mkdtempSync(join(tmpdir(), 'catch-up-vault-reports-')))
    env = {
      ...(process.env as Record<string, string>),
      TMPDIR: reports,
      TZ: 'UTC',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_AUTHOR_DATE: committed,
      GIT_COMMITTER_DATE: committed,
    }
    mkdirSync(vault)
    symlinkSync(vaultTypesModules, join(vault, 'node_modules'))
    writeFileSync(join(root, '.gitignore'), 'node_modules\n')
    git('init', '-q', '-b', 'main')
    note('tasks/alpha.md', '---\ntype: task\nstatus: open\nrelated:\n  - "[[beta]]"\n  - "[[gamma]]"\n---\nalpha body\n')
    note('notes/beta.md', '---\ntype: note\nstatus: superseded\nrelated: "[[far]]"\n---\nbeta body\n')
    note('notes/gamma.md', '---\ntype: note\nparent: "[[alpha]]"\n---\ngamma body\n')
    note('notes/far.md', '---\ntype: note\n---\nfar body\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'seed | vault')
    note('notes/delta.md', '---\ntype: note\nstatus: draft\n---\nmentions zeta-keyword\n')
    note('notes/gamma.md', '---\ntype: note\nparent: "[[alpha]]"\n---\ngamma body, edited\n')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(reports, { recursive: true, force: true })
  })

  test('lists the anchor, its one-hop links both ways and grep hits with git state and status groups', () => {
    const hash = git('log', '-1', '--format=%h')
    const { code, out, err } = run('alpha', '--grep', 'zeta-keyword')

    expect(err).toBe('')
    expect(code).toBe(0)
    expect(out.split('\n').filter((l) => l.startsWith('- notes:') || l.startsWith('- params:'))).toEqual([
      '- notes: 4 (anchors 1, hop1 2, grep-only 1) of 5 in vault',
      '- params: hops 1, frontmatter links only, grep /zeta-keyword/i',
    ])
    expect(section(out, 'Notes')).toEqual([
      '| updated | path | type | status | hop/dir | last commit | subject | git |',
      '|---|---|---|---|---|---|---|---|',
      `| 2026-11-01 12:00 | notes/beta.md | note | superseded | 1 out | 2026-11-01 ${hash} | seed \\| vault |  |`,
      `| 2026-11-01 12:00 | notes/gamma.md | note |  | 1 out+back | 2026-11-01 ${hash} | seed \\| vault | modified |`,
      `| 2026-11-01 12:00 | tasks/alpha.md | task | open | 0 anchor | 2026-11-01 ${hash} | seed \\| vault |  |`,
      '| 2026-10-01 09:00 | notes/delta.md | note | draft | - grep | - | - | untracked |',
    ])
    expect(section(out, 'Status flags')).toEqual([
      '### superseded (1)',
      '- notes/beta.md (note, 2026-11-01 12:00)',
      '### draft (1)',
      '- notes/delta.md (note, 2026-10-01 09:00)',
      '### open (1)',
      '- tasks/alpha.md (task, 2026-11-01 12:00)',
    ])
    expect(section(out, 'Dirty')).toEqual([
      '- modified: notes/gamma.md (mtime 2026-10-01 09:00)',
      '- untracked: notes/delta.md (mtime 2026-10-01 09:00)',
    ])
  })

  test('two hops reach the notes linked from the first ring', () => {
    const { out } = run('alpha', '--hops', '2')

    expect(section(out, 'Notes').slice(2).map((l) => l.split(' | ').slice(1, 5).join(' | '))).toEqual([
      'notes/beta.md | note | superseded | 1 out',
      'notes/far.md | note |  | 2 out',
      'notes/gamma.md | note |  | 1 out+back',
      'tasks/alpha.md | task | open | 0 anchor',
    ])
  })

  test('the run does not rewrite the index of the inspected repo', () => {
    const touched = new Date('2026-10-05T09:00:00Z')
    utimesSync(join(vault, 'tasks', 'alpha.md'), touched, touched)
    const index = join(root, '.git', 'index')
    const before = { hash: Bun.hash(readFileSync(index)), mtime: statSync(index).mtimeMs }

    expect(run('alpha').code).toBe(0)
    expect({ hash: Bun.hash(readFileSync(index)), mtime: statSync(index).mtimeMs }).toEqual(before)
    expect(existsSync(`${index}.lock`)).toBe(false)
  })

  test('an unknown anchor fails with substring candidates', () => {
    const { code, out, err } = run('alph')

    expect(out).toBe('')
    expect(err).toBe('vault-region: unknown anchor "alph", close matches:\n  tasks/alpha.md\n')
    expect(code).toBe(1)
    expect(run('bta').err).toBe('vault-region: unknown anchor "bta"\n')
  })

  test('bad input is a usage error', () => {
    expect(run().code).toBe(2)
    expect(run('alpha', '--hops', '-1').code).toBe(2)
    expect(run('alpha', '--grep', '(').code).toBe(2)
  })
})
