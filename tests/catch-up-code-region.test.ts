import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const script = resolve(import.meta.dir, '..', '.apm', 'skills', 'catch-up', 'scripts', 'code-region.ts')

let root: string
let origin: string
let repo: string
let env: Record<string, string>

const day = 86400000

function localDate(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * day)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function gitIn(cwd: string, args: string[], extra: Record<string, string> = {}): string {
  const res = Bun.spawnSync(['git', '-C', cwd, ...args], { env: { ...env, ...extra } })
  if (res.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr.toString()}`)
  return res.stdout.toString().trim()
}

function git(...args: string[]): string {
  return gitIn(repo, args)
}

function commitIn(cwd: string, files: Record<string, string>, message: string, daysAgo = 10): string {
  for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content)
  gitIn(cwd, ['add', ...Object.keys(files)])
  const when = `${localDate(daysAgo)}T12:00:00`
  gitIn(cwd, ['commit', '-q', '-m', message], { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when })
  return gitIn(cwd, ['rev-parse', 'HEAD'])
}

function commit(files: Record<string, string>, message: string, daysAgo = 10): string {
  return commitIn(repo, files, message, daysAgo)
}

function run(...args: string[]) {
  const res = Bun.spawnSync(['bun', script, ...args], { env })
  return { code: res.exitCode, out: report(res.stdout.toString()), err: res.stderr.toString() }
}

function report(stdout: string): string {
  if (stdout === '') return ''
  expect(stdout).toMatch(new RegExp(`^${root}/catch-up-code-[0-9a-f]{12}\\.md\n$`))
  return readFileSync(stdout.trimEnd(), 'utf8')
}

function section(out: string, repoLabel: string, heading: string): string[] {
  const repoStart = out.indexOf(`## ${repoLabel}\n`)
  const start = out.indexOf(`### ${heading}`, repoStart)
  const end = out.indexOf('\n##', start + 4)
  return out
    .slice(start, end === -1 ? undefined : end)
    .split('\n')
    .slice(1)
    .filter((l) => l.length > 0)
}

function attention(out: string): string[] {
  const start = out.indexOf('## Needs attention')
  return out
    .slice(start)
    .split('\n')
    .filter((l) => l.startsWith('- '))
}

function short(sha: string): string {
  return sha.slice(0, 8)
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'code-region-test-')))
  origin = join(root, 'origin.git')
  repo = join(root, 'app')
  env = {
    ...(process.env as Record<string, string>),
    HOME: root,
    TMPDIR: root,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
    TZ: process.env.TZ ?? 'UTC',
  }
  mkdirSync(origin)
  gitIn(origin, ['init', '-q', '--bare', '-b', 'main'])
  const seed = join(root, 'seed')
  mkdirSync(seed)
  gitIn(seed, ['init', '-q', '-b', 'main'])
  commitIn(seed, { 'a.txt': 'a0\n', 'b.txt': 'b0\n' }, 'init', 30)
  gitIn(seed, ['push', '-q', origin, 'main'])
  gitIn(root, ['clone', '-q', origin, repo])
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

test('squash-merged, rebase-merged and unlanded branches get their landed and pushed state against origin', () => {
  git('switch', '-q', '-c', 'feature/SD-1-squashed')
  const squashedFirst = commit({ 'a.txt': 'a1\n' }, 'SD-1 first step', 12)
  const squashedTip = commit({ 'c.txt': 'c1\n' }, 'SD-1 second step', 11)
  git('push', '-q', '-u', 'origin', 'feature/SD-1-squashed')
  git('switch', '-q', '-c', 'fix/sd-1-rebased', 'main')
  const rebasedTip = commit({ 'd.txt': 'd1\n' }, 'SD-1 rebased fix', 9)
  git('switch', '-q', 'main')
  git('merge', '-q', '--squash', 'feature/SD-1-squashed')
  const squash = commit({}, 'SD-1 squashed feature (#1)', 8)
  git('cherry-pick', 'fix/sd-1-rebased')
  const picked = git('rev-parse', 'HEAD')
  git('push', '-q', 'origin', 'main')
  git('push', '-q', 'origin', '--delete', 'feature/SD-1-squashed')
  git('switch', '-q', '-c', 'pickup-sd-1-follow-up')
  const unlandedFirst = commit({ 'b.txt': 'b1\n' }, 'SD-1 follow up one', 6)
  const unlandedTip = commit({ 'b.txt': 'b2\n' }, 'SD-1 follow up two', 5)
  git('switch', '-q', 'main')

  const { code, out, err } = run('--match', 'SD-1', repo)
  expect(err).toBe('')
  expect(code).toBe(0)
  expect(section(out, 'app', 'Branches')).toEqual([
    '| branch | last commit | vs origin/main | landed | pushed | worktree |',
    '|---|---|---|---|---|---|',
    `| pickup-sd-1-follow-up | ${localDate(5)} ${short(unlandedTip)} SD-1 follow up two | +2 -0 | no (cherry +2/2) | local only |  |`,
    `| fix/sd-1-rebased | ${localDate(9)} ${short(rebasedTip)} SD-1 rebased fix | +1 -2 | yes (cherry) | local only |  |`,
    `| feature/SD-1-squashed | ${localDate(11)} ${short(squashedTip)} SD-1 second step | +2 -2 | yes (squash) | origin gone |  |`,
  ])
  expect(attention(out)).toEqual([
    `- app: branch \`pickup-sd-1-follow-up\` not landed — 2 ahead of origin/main, last commit ${localDate(5)} (5d ago), local only`,
    '- app: cleanup candidate — branch `fix/sd-1-rebased` landed (cherry), still present locally',
    '- app: cleanup candidate — branch `feature/SD-1-squashed` landed (squash), still present locally',
  ])
  expect(section(out, 'app', 'Commits since')).toEqual([
    '`SD-1` — 7',
    `- ${localDate(0)} ${short(picked)} on origin/main: SD-1 rebased fix`,
    `- ${localDate(5)} ${short(unlandedTip)} NOT on origin/main (pickup-sd-1-follow-up): SD-1 follow up two`,
    `- ${localDate(6)} ${short(unlandedFirst)} NOT on origin/main (pickup-sd-1-follow-up~1): SD-1 follow up one`,
    `- ${localDate(8)} ${short(squash)} on origin/main: SD-1 squashed feature (#1)`,
    `- ${localDate(9)} ${short(rebasedTip)} NOT on origin/main (fix/sd-1-rebased): SD-1 rebased fix`,
    `- ${localDate(11)} ${short(squashedTip)} NOT on origin/main (feature/SD-1-squashed): SD-1 second step`,
    `- ${localDate(12)} ${short(squashedFirst)} NOT on origin/main (feature/SD-1-squashed~1): SD-1 first step`,
  ])
})

test('a squash that also touched other files still counts as landed when the branch files match origin', () => {
  git('switch', '-q', '-c', 'feature/SD-2-mixed')
  commit({ 'a.txt': 'a1\n' }, 'SD-2 one', 12)
  commit({ 'a.txt': 'a2\n' }, 'SD-2 two', 11)
  git('switch', '-q', 'main')
  commit({ 'a.txt': 'a2\n', 'b.txt': 'b-extra\n' }, 'SD-2 squashed with a review fix', 8)
  git('push', '-q', 'origin', 'main')

  const { out } = run('--match', 'SD-2', repo)
  expect(section(out, 'app', 'Branches')[2]).toEndWith('| +2 -1 | yes (content) | local only |  |')

  commit({ 'a.txt': 'a3\n' }, 'later edit on main', 4)
  git('push', '-q', 'origin', 'main')
  expect(section(run('--match', 'SD-2', repo).out, 'app', 'Branches')[2]).toEndWith(
    '| +2 -2 | no (cherry +2/2) | local only |  |',
  )
})

test('unpushed default-branch commits are flagged even when nothing matches', () => {
  const freshClone = section(run('--match', 'nothing-here', repo).out, 'app', 'Freshness')
  expect(freshClone).toEqual([
    '- FETCH_HEAD: never fetched',
    '- default branch: main',
    '- local main vs origin/main: in sync',
    '- unpushed on local main: none',
  ])

  const local = commit({ 'b.txt': 'b-local\n' }, 'local tweak', 2)
  git('fetch', '-q')
  const { out } = run('--match', 'nothing-here', repo)
  const freshness = section(out, 'app', 'Freshness')
  expect(freshness[0]).toMatch(/^- FETCH_HEAD: \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(today\)$/)
  expect(freshness.slice(1)).toEqual([
    '- default branch: main',
    '- local main vs origin/main: ahead 1, behind 0',
    '- UNPUSHED on local main (1):',
    `  - ${localDate(2)} ${git('rev-parse', '--short', local)} local tweak`,
  ])
  expect(attention(out)).toEqual([
    `- app: 1 unpushed commit(s) on local main — ${localDate(2)} ${git('rev-parse', '--short', local)} local tweak`,
  ])
})

test('local default branch that is behind origin is compared against origin, not itself', () => {
  const other = join(root, 'other')
  gitIn(root, ['clone', '-q', origin, other])
  commitIn(other, { 'a.txt': 'from-other\n' }, 'SD-3 landed elsewhere', 3)
  gitIn(other, ['push', '-q', 'origin', 'main'])
  git('fetch', '-q')
  git('switch', '-q', '-c', 'feature/SD-3', 'origin/main')
  git('switch', '-q', 'main')

  const { out } = run('--match', 'SD-3', repo)
  expect(section(out, 'app', 'Freshness')[2]).toBe('- local main vs origin/main: ahead 0, behind 1')
  expect(section(out, 'app', 'Freshness')[3]).toBe('- unpushed on local main: none')
  expect(section(out, 'app', 'Branches')[2]).toEndWith('| +0 -0 | no own commits | local only |  |')
})

test('worktrees report dirt and landing, and off-topic ones are listed outside the match', () => {
  git('switch', '-q', '-c', 'pickup-sd-4-work')
  const tip = commit({ 'b.txt': 'b1\n' }, 'SD-4 work', 6)
  git('switch', '-q', '-c', 'chore/unrelated', 'main')
  commit({ 'c.txt': 'c1\n' }, 'unrelated', 6)
  git('switch', '-q', 'main')
  git('branch', 'chore/landed')
  const paseo = join(root, '.paseo', 'worktrees', 'ab12', 'sly-fox')
  const other = join(root, '.local', 'share', 'worktrees', 'app', 'chore-unrelated')
  const landed = join(root, '.local', 'share', 'worktrees', 'app', 'chore-landed')
  git('worktree', 'add', '-q', paseo, 'pickup-sd-4-work')
  git('worktree', 'add', '-q', other, 'chore/unrelated')
  git('worktree', 'add', '-q', landed, 'chore/landed')
  writeFileSync(join(paseo, 'a.txt'), 'dirty\n')
  writeFileSync(join(paseo, 'new.txt'), 'new\n')
  writeFileSync(join(repo, 'a.txt'), 'unrelated\n')
  git('stash', 'push', '-q', '-m', 'unrelated wip')
  writeFileSync(join(repo, 'a.txt'), 'stashed\n')
  git('stash', 'push', '-q', '-m', 'SD-4 half-done idea')
  writeFileSync(join(repo, 'scratch.txt'), 'x\n')

  const { out } = run('--match', 'sd-4', repo)
  expect(section(out, 'app', 'Branches')[2]).toBe(
    `| pickup-sd-4-work | ${localDate(6)} ${short(tip)} SD-4 work | +1 -0 | no (cherry +1/1) | local only | ${paseo} |`,
  )
  expect(section(out, 'app', 'Worktrees')).toEqual([
    '| path | branch | in match | changed | untracked | landed |',
    '|---|---|---|---|---|---|',
    `| ${paseo} | pickup-sd-4-work | yes | 1 | 1 | no (cherry +1/1), +1 |`,
    `| ${repo} | main | no | 0 | 1 | no own commits |`,
    `| ${other} | chore/unrelated | no | 0 | 0 | no (cherry +1/1), +1 |`,
  ])
  expect(section(out, 'app', 'Stash')).toEqual([`- stash@{0} ${localDate(0)} On main: SD-4 half-done idea`])
  expect(attention(out)).toEqual([
    `- app: branch \`pickup-sd-4-work\` not landed — 1 ahead of origin/main, last commit ${localDate(6)} (6d ago), local only, worktree ${paseo}`,
    `- app: dirty worktree ${paseo} (pickup-sd-4-work) — 1 changed, 1 untracked`,
    `- app: 1 dirty worktree(s) — ${repo} (main: 0 changed, 1 untracked)`,
    '- app: 1 worktree(s) with unlanded commits — chore/unrelated +1',
  ])
  expect(out).toContain('Outside the match (same repos):')
})

test('a worktree dir under the worktree roots whose gitdir is gone is reported as an orphan', () => {
  git('switch', '-q', '-c', 'feature/SD-5')
  git('switch', '-q', 'main')
  const orphan = join(root, '.paseo', 'worktrees', 'cd34', 'lost-owl')
  git('worktree', 'add', '-q', orphan, 'feature/SD-5')
  rmSync(join(repo, '.git', 'worktrees', 'lost-owl'), { recursive: true, force: true })

  const { out } = run('--match', 'SD-5', repo)
  expect(section(out, 'app', 'Worktrees')).toEqual([
    '| path | branch | in match | changed | untracked | landed |',
    '|---|---|---|---|---|---|',
    `| ${orphan} | (unregistered) | no | 0 | 0 | orphan dir: gitdir gone |`,
  ])
  expect(attention(out)).toContain(
    `- app: orphan worktree dir ${orphan} — its gitdir under this repo is gone, \`git worktree list\` does not see it`,
  )
})

test('the run leaves every ref, the index and FETCH_HEAD untouched', () => {
  git('switch', '-q', '-c', 'feature/SD-6')
  commit({ 'a.txt': 'a1\n' }, 'SD-6 change', 3)
  git('switch', '-q', 'main')
  git('fetch', '-q')
  writeFileSync(join(repo, 'b.txt'), 'dirty\n')
  utimesSync(join(repo, 'a.txt'), new Date(Date.now() - 5 * day), new Date(Date.now() - 5 * day))
  const snapshot = () => [
    git('for-each-ref'),
    git('--no-optional-locks', 'status', '--porcelain'),
    git('worktree', 'list', '--porcelain'),
    git('count-objects', '-v'),
    String(Bun.hash(readFileSync(join(repo, '.git', 'index')))),
    String(statSync(join(repo, '.git', 'FETCH_HEAD')).mtimeMs),
  ]
  const before = snapshot()
  expect(run('--match', 'SD-6', repo).code).toBe(0)
  expect(snapshot()).toEqual(before)
})

test('bad input fails with a usage error and a missing repo is reported per repo', () => {
  expect(run(repo).code).toBe(2)
  expect(run('--match', 'x').code).toBe(2)
  expect(run('--match', 'x', '--since', '1.1.2026', repo).code).toBe(2)
  const { code, out } = run('--match', 'x', join(root, 'nope'), repo)
  expect(code).toBe(0)
  expect(attention(out)).toEqual(['- nope: path does not exist'])
})

test('a branch that only changes a non-ASCII file name is not mistaken for landed content', () => {
  git('switch', '-q', '-c', 'feature/SD-7-notes')
  const tip = commit({ 'заметка.md': 'черновик\n' }, 'SD-7 note', 4)
  git('switch', '-q', 'main')

  const { out } = run('--match', 'SD-7', repo)
  expect(section(out, 'app', 'Branches')[2]).toBe(
    `| feature/SD-7-notes | ${localDate(4)} ${short(tip)} SD-7 note | +1 -0 | no (cherry +1/1) | local only |  |`,
  )
  expect(attention(out)).toEqual([
    `- app: branch \`feature/SD-7-notes\` not landed — 1 ahead of origin/main, last commit ${localDate(4)} (4d ago), local only`,
  ])
})

test('a merged local branch whose origin copy got a new commit is reported from the unmerged tip', () => {
  git('switch', '-q', '-c', 'feature/SD-8')
  commit({ 'c.txt': 'c1\n' }, 'SD-8 first', 9)
  git('push', '-q', '-u', 'origin', 'feature/SD-8')
  git('switch', '-q', 'main')
  git('merge', '-q', '--no-ff', '-m', 'merge SD-8', 'feature/SD-8')
  git('push', '-q', 'origin', 'main')
  const other = join(root, 'other')
  gitIn(root, ['clone', '-q', '-b', 'feature/SD-8', origin, other])
  const late = commitIn(other, { 'c.txt': 'c2\n' }, 'SD-8 late fix', 3)
  gitIn(other, ['push', '-q', 'origin', 'feature/SD-8'])
  git('fetch', '-q')

  const { out } = run('--match', 'SD-8', repo)
  expect(section(out, 'app', 'Branches')[2]).toBe(
    `| feature/SD-8 | ${localDate(3)} ${short(late)} SD-8 late fix | +1 -1 | no (cherry +1/1) | local behind 1 |  |`,
  )
  expect(attention(out)).toEqual([
    `- app: branch \`feature/SD-8\` not landed — 1 ahead of origin/main, last commit ${localDate(3)} (3d ago), local behind 1`,
  ])
})

test('a branch without own commits is not called merged, and a dirty worktree blocks its cleanup line', () => {
  git('switch', '-q', '-c', 'feature/SD-9-empty')
  git('switch', '-q', '-c', 'feature/SD-9-merged', 'main')
  commit({ 'c.txt': 'c1\n' }, 'SD-9 merged work', 7)
  git('switch', '-q', 'main')
  git('merge', '-q', '--no-ff', '-m', 'merge SD-9', 'feature/SD-9-merged')
  git('push', '-q', 'origin', 'main')
  git('branch', 'feature/SD-9-idle', 'main~1')
  const wt = join(root, '.local', 'share', 'worktrees', 'app', 'feature-SD-9-empty')
  git('worktree', 'add', '-q', wt, 'feature/SD-9-empty')
  writeFileSync(join(wt, 'a.txt'), 'wip\n')

  const { out } = run('--match', 'SD-9', repo)
  expect(section(out, 'app', 'Branches').slice(2).map((l) => l.split(' | ').slice(3).join(' | '))).toEqual([
    'yes (merged) | local only |  |',
    `no own commits | local only | ${wt} |`,
    'no own commits | local only |  |',
  ])
  expect(attention(out)).toEqual([
    '- app: cleanup candidate — branch `feature/SD-9-merged` landed (merged), still present locally',
    '- app: cleanup candidate — branch `feature/SD-9-idle` has no own commits (at or behind origin/main), still present locally',
    `- app: dirty worktree ${wt} (feature/SD-9-empty) — 1 changed, 0 untracked`,
  ])
})

test('a dangling origin/HEAD falls back to an existing default branch', () => {
  git('switch', '-q', '-c', 'feature/SD-10')
  commit({ 'c.txt': 'c1\n' }, 'SD-10 work', 4)
  git('switch', '-q', 'main')
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/pruned')

  const { out } = run('--match', 'SD-10', repo)
  expect(section(out, 'app', 'Freshness')[1]).toBe('- default branch: main')
  expect(section(out, 'app', 'Branches')[2]).toEndWith('| +1 -0 | no (cherry +1/1) | local only |  |')
})

test('an orphan worktree dir with a relative gitdir is still recognised', () => {
  git('switch', '-q', '-c', 'feature/SD-11')
  git('switch', '-q', 'main')
  const orphan = join(root, '.local', 'share', 'worktrees', 'app', 'feature-SD-11')
  git('-c', 'worktree.useRelativePaths=true', 'worktree', 'add', '-q', orphan, 'feature/SD-11')
  expect(readFileSync(join(orphan, '.git'), 'utf8')).toStartWith('gitdir: ../')
  rmSync(join(repo, '.git', 'worktrees', 'feature-SD-11'), { recursive: true, force: true })

  const { out } = run('--match', 'SD-11', repo)
  expect(section(out, 'app', 'Worktrees')).toEqual([
    '| path | branch | in match | changed | untracked | landed |',
    '|---|---|---|---|---|---|',
    `| ${orphan} | (unregistered) | yes | 0 | 0 | orphan dir: gitdir gone |`,
  ])
})
