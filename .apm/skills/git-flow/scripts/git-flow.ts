#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import { parseArgs } from 'node:util'

const CONFIG_PATH = '.agents/project.toml'
const PERSONAL_DIR = join(homedir(), '.config/agent-harness/projects')
const PUSH_TIMEOUT_MS = 60_000
const USER_GIT = 'env -u GIT_CONFIG_GLOBAL git'

const CHOICES: Record<string, unknown[]> = {
  work: ['branch', 'trunk'],
  via: ['pr', 'local'],
  commits: ['keep', 'tidy', 'squash'],
  update: ['merge', 'rebase', 'none'],
  merge_commit: [true, false],
  after_commit: ['none', 'push', 'land'],
  review: [true, false],
  push_deploys: [true, false],
}
const TEXTS = ['base', 'start_notes', 'branch_format', 'commit_format', 'commit_notes']
const RIGHTS = ['push', 'pr', 'merge']
const LONG_LIVED = ['main', 'master', 'trunk', 'develop']
const MERGE_FIELDS = ['via', 'commits', 'update', 'merge_commit', 'after_commit']

const SLASH = String.raw`\/\/|\{?\/\*(?!.*\*\/\s*[^\s}])|\*(?=[\s/]|$)(?!.*\{$)`
const CSS_RULE = String.raw`\*[^@{]*\{[^@{}]*:[^@{}]*\}`
const COMMENT_STARTS: [string, RegExp][] = [
  ['ts tsx mts cts js jsx mjs cjs go rs c h cc cpp hpp m mm cs java kt kts swift scala dart php proto zig', new RegExp(`^(${SLASH})`)],
  ['css scss less', new RegExp(`^(?!${CSS_RULE})(${SLASH})`)],
  ['html vue svelte', new RegExp(`^(?!${CSS_RULE})(<!--(?!.*-->\\s*\\S)|${SLASH})`)],
  ['sh bash zsh fish py rb pl ex exs r jl nix tf', /^#/],
  ['sql lua', /^--/],
]
const TOOL_DIRECTIVES = [
  /^#!\s*\//,
  /^\W*(eslint|oxlint|oxfmt|biome-ignore|prettier-ignore|stylua|selene|luacheck|@?ts-|shellcheck|noqa|type: ignore|pragma|(end)?region\b|(c8|v8|istanbul) ignore|SPDX-|copyright\b)/i,
  /^\W*(@(vitest|jest)-environment\b|(ruff|fmt):|swift-tools-version\b)/,
  /^\/\/\/\s*<reference\s+(types|path|lib)\s*=/,
  /^\/\*\*?\s*(@(type|satisfies)\s*\{.*\}|(@jsx\w*\s+[^\s*]+\s*)+)\s*\*\/$/,
]

const DEFAULTS = {
  work: 'branch',
  via: 'pr',
  commits: 'keep',
  update: 'merge',
  merge_commit: true,
  after_commit: 'none',
  allow: [] as string[],
  review: true,
  push_deploys: false,
}

type Rules = ReturnType<typeof parseRules>
type Config = ReturnType<typeof loadConfig>

class Refusal extends Error {}

const { GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_CONFIG_GLOBAL, ...env } = process.env

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { repo: { type: 'string', short: 'C', default: '.' }, 'user-asked': { type: 'boolean', default: false } },
  })
  const [command, argument] = positionals
  const root = git(values.repo, ['rev-parse', '--show-toplevel'])
  if (command === 'comments') return refuseAddedComments(root, readFileSync(0, 'utf8'))
  if (command === 'check') return checkFile(argument ?? join(root, CONFIG_PATH), getRemote(root))

  const config = loadConfig(root)
  if (command === 'rules' && argument) return printRules(root, config, argument)
  if (command === 'after-commit') return runAfterCommit(root, config)
  if (command !== 'land') throw new Refusal('usage: git-flow.ts [-C <repo>] rules start|commit|land | land [--user-asked] | check [<path>] | comments < <diff>')

  if (!config.allow.includes('merge') && !values['user-asked']) {
    throw new Refusal('"merge" is missing from git.allow; show the branch and stop, or pass --user-asked if the user asked to land it')
  }
  console.log(land(root, config))
}

function loadConfig(root: string) {
  const remote = getRemote(root)
  const defaultBranch = getDefaultBranch(root, remote)
  const onServer = readFrom(root, `${remote}/${defaultBranch}`, remote)
  const onLocal = onServer && onServer.via !== 'local' ? undefined : readFrom(root, `${defaultBranch}`, remote)
  const rules = onLocal ?? onServer ?? readPersonal(root, remote) ?? parseRules('', '', remote)
  const allow = rules.after_commit === 'land' ? [...new Set([...rules.allow, 'merge'])] : rules.allow
  return { ...rules, allow, base: rules.base ?? defaultBranch, defaultBranch, remote }
}

function readFrom(root: string, ref: string, remote?: string): Rules | undefined {
  const { ok, out } = tryGit(root, ['show', `${ref}:${CONFIG_PATH}`])
  return ok ? parseRules(out, `${ref}:${CONFIG_PATH}`, remote) : undefined
}

function checkFile(path: string, remote?: string): void {
  if (!existsSync(path)) throw new Refusal(`${path} does not exist`)
  parseRules(readFileSync(path, 'utf8'), path, remote)
  console.log('ok')
}

function parseRules(text: string, source: string, remote?: string) {
  const section = (parseToml(text, source).git ?? {}) as Record<string, unknown>
  const refuse = (message: string) => {
    throw new Refusal(`${source}: git.${message}`)
  }

  for (const [key, value] of Object.entries(section)) {
    if (CHOICES[key] && !CHOICES[key].includes(value)) refuse(`${key} must be one of: ${CHOICES[key].join(', ')}`)
    if (TEXTS.includes(key) && (typeof value !== 'string' || !value)) refuse(`${key} must be a non-empty string`)
    if (key === 'allow' && !(Array.isArray(value) && value.every((right) => RIGHTS.includes(right)))) refuse(`allow must be a list of: ${RIGHTS.join(', ')}`)
    if (key !== 'allow' && !CHOICES[key] && !TEXTS.includes(key)) refuse(`${key} is not a known field`)
  }

  const texts = section as Partial<Record<'base' | 'start_notes' | 'branch_format' | 'commit_format' | 'commit_notes', string>>
  const rules = { ...DEFAULTS, via: remote ? 'pr' : 'local', ...texts, text }
  const { work, via, commits, update, merge_commit, after_commit, review } = rules
  const extra = MERGE_FIELDS.find((key) => key in section)
  if (work === 'trunk' && extra) refuse(`${extra} has no meaning with work = "trunk"`)
  if (via === 'pr' && !remote) refuse('via = "pr" needs a remote')
  if (via === 'pr' && update === 'none') refuse('update = "none" does not work with via = "pr"')
  if (!merge_commit && commits !== 'squash' && update !== 'rebase') refuse(`merge_commit = false with commits = "${commits}" needs update = "rebase"`)
  if (merge_commit && commits === 'squash' && via === 'pr') refuse('merge_commit must be false for commits = "squash" with via = "pr"')
  if (after_commit === 'land' && (via === 'pr' || review)) refuse('after_commit = "land" needs via = "local" and review = false')
  return rules
}

function parseToml(text: string, source: string): Record<string, unknown> {
  try {
    return Bun.TOML.parse(text) as Record<string, unknown>
  } catch (error) {
    throw new Refusal(`${source}: invalid TOML: ${(error as Error).message.split('\n')[0]}`)
  }
}

function readPersonal(root: string, remoteName?: string): Rules | undefined {
  if (!existsSync(PERSONAL_DIR)) return undefined
  const urls = tryGit(root, ['config', '--get-regexp', '^remote\\..*\\.url$']).out.split('\n').map((line) => toRepoPath(line.split(' ')[1] ?? ''))

  for (const name of readdirSync(PERSONAL_DIR).filter((entry) => entry.endsWith('.toml')).sort()) {
    const source = join(PERSONAL_DIR, name)
    const text = readFileSync(source, 'utf8')
    const { remote } = parseToml(text, source)
    if (typeof remote !== 'string') throw new Refusal(`${source}: remote must be a pattern such as github.com/owner/*`)
    const pattern = new Bun.Glob(toRepoPath(remote))
    if (urls.some((url) => pattern.match(url))) return parseRules(text, source, remoteName)
  }
}

function toRepoPath(url: string): string {
  return url.replace(/^\w+:\/\//, '').replace(/^[^@/]+@/, '').replace(':', '/').replace(/\.git$/, '')
}

function refuseAddedComments(root: string, diff: string): void {
  const found = findAddedComments(diff)
  if (!found.length) return
  const attributes = git(root, ['check-attr', '-z', 'linguist-generated', 'linguist-vendored', '--', ...new Set(found.map(({ path }) => path))]).split('\0')
  const skipped = new Set(attributes.filter((_, index) => /^(set|true)$/.test(attributes[index + 2] ?? '') && index % 3 === 0))
  const refused = found.filter(({ path }) => !skipped.has(path))
  if (!refused.length) return
  throw new Refusal(
    `the diff adds whole-line code comments:\n${refused.map(({ path, line, text }) => `  ${path}:${line}: ${text}`).join('\n')}\nRemove only the ones you wrote without being asked.\nIf the others are the user's, requested, generated, or not comments at all, repeat with --allow-comments`,
  )
}

function findAddedComments(diff: string) {
  const removed = new Set<string>()
  const added: { path: string; line: number; text: string }[] = []
  let [path, line, oldLeft, newLeft] = ['', 0, 0, 0]

  for (const row of diff.split('\n')) {
    const text = row.slice(1).trim()
    if (oldLeft && row[0] === '-') {
      oldLeft--
      removed.add(text)
    } else if (newLeft && row[0] === '+') {
      newLeft--
      added.push({ path, line: line++, text })
    } else if (row.startsWith('+++ ')) {
      path = row.slice('+++ b/'.length).replace(/\t$/, '')
    } else {
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row)
      if (hunk) [oldLeft, line, newLeft] = [Number(hunk[1] ?? 1), Number(hunk[2]), Number(hunk[3] ?? 1)]
    }
  }

  return added.filter(({ path, text }) => {
    const start = COMMENT_STARTS.find(([extensions]) => extensions.split(' ').includes(extname(path).slice(1)))?.[1]
    return start?.test(text) && !TOOL_DIRECTIVES.some((directive) => directive.test(text)) && !removed.has(text)
  })
}

function getRemote(root: string): string | undefined {
  const remotes = git(root, ['remote']).split('\n').filter(Boolean)
  return remotes.includes('origin') ? 'origin' : remotes[0]
}

function getDefaultBranch(root: string, remote?: string): string | undefined {
  const head = tryGit(root, ['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`])
  if (head.ok) return head.out.slice(`${remote}/`.length)
  return LONG_LIVED.find((name) => exists(root, `refs/heads/${name}`))
}

function isWorkBranch(branch: string, { base, defaultBranch }: Config): boolean {
  return Boolean(branch && base) && ![base, defaultBranch, ...LONG_LIVED, 'production', 'staging'].includes(branch)
}

function printRules(root: string, config: Config, action: string): void {
  const print = { start: printStartRules, commit: printCommitRules, land: printLandRules }[action]
  if (!print) throw new Refusal(`no rules for "${action}", use start, commit or land`)
  print(config, root)

  const file = join(root, CONFIG_PATH)
  if (existsSync(file) && readFileSync(file, 'utf8').trimEnd() !== config.text) {
    console.log(`note: ${CONFIG_PATH} in this working tree is not in effect, a change applies once it lands on ${config.defaultBranch}`)
  }
}

function printStartRules({ work, via, remote, base, start_notes, branch_format }: Config): void {
  console.log(`work: ${work === 'trunk' ? `commit directly to ${base}` : 'in its own branch and worktree'}`)
  console.log(`start from: ${start_notes ?? (via === 'pr' ? `${remote}/${base}, fetch it first` : (base ?? 'unknown'))}`)
  if (start_notes && remote) console.log(`fetch first: ${remote}`)
  console.log(`branch name: ${branch_format ?? 'no fixed format'}`)
}

function printCommitRules(config: Config, root: string): void {
  const commitlint = readdirSync(root).find((name) => /^(\.commitlintrc(\..+)?|commitlint\.config\..+)$/.test(name))
  const inWorkBranch = isWorkBranch(git(root, ['branch', '--show-current']), config)
  const next = { push: `the script pushes this branch to ${config.remote}`, land: `the script merges this branch into ${config.base}` }[config.after_commit]
  console.log(`base: ${config.base ?? 'unknown'}`)
  console.log(`format: ${commitlint ? `commitlint, see ${commitlint}` : (config.commit_format ?? 'not set, follow the recent commits')}`)
  if (config.commit_notes) console.log(`notes: ${config.commit_notes}`)
  console.log(`after the commit: ${(inWorkBranch && next) || 'nothing, the commit stays local'}`)
}

function printLandRules({ base, via, review, allow, push_deploys }: Config): void {
  console.log(`base: ${base ?? 'unknown'}`)
  console.log(`via: ${via === 'pr' ? 'pull request' : 'local merge'}`)
  console.log(`independent review of the exact SHA: ${review ? 'required' : 'not required'}`)
  console.log(`allowed without asking: ${allow.join(', ') || 'nothing, show the branch and stop'}`)
  if (push_deploys) console.log(`deploy: a push to ${base} deploys, ask the user first`)
}

function runAfterCommit(root: string, config: Config): void {
  const { after_commit, remote } = config
  const branch = git(root, ['branch', '--show-current'])
  if (after_commit === 'none' || !isWorkBranch(branch, config)) return

  try {
    if (after_commit === 'push') {
      const pushed = tryGit(root, ['push', '--no-follow-tags', String(remote), `HEAD:refs/heads/${branch}`], PUSH_TIMEOUT_MS)
      if (!pushed.ok) throw new Refusal(`push failed, the next one will send everything: ${pushed.err || 'timed out'}`)
      console.log(`pushed ${branch} to ${remote}`)
      return
    }
    console.log(land(root, config))
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    console.error(`WARNING: the commit is kept in ${branch}, but ${after_commit} did not happen: ${error.message}`)
  }
}

function land(root: string, config: Config, attempts = 5): string {
  const { work, via, base, remote, commits, update, merge_commit, allow, push_deploys } = config
  const branch = git(root, ['branch', '--show-current'])
  if (!base) throw new Refusal(`cannot tell the default branch, try git remote set-head ${remote} --auto`)
  if (work === 'trunk' || !isWorkBranch(branch, config)) throw new Refusal(`nothing to land: ${branch || 'a detached HEAD'} is not a work branch`)

  const target = via === 'pr' ? `${remote}/${base}` : base
  const targetSha = git(root, ['rev-parse', '--verify', `${target}^{commit}`])
  const head = git(root, ['rev-parse', 'HEAD'])
  if (isAncestor(root, head, targetSha)) return `nothing to land: ${target} already contains ${branch}`
  readFrom(root, head, remote)

  const merged = tryGit(root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', targetSha, head])
  const [tree = '', ...conflicts] = merged.out.split('\n')
  if (!merged.ok && !conflicts.length) throw new Refusal(merged.err)
  if (update === 'rebase' && !isAncestor(root, targetSha, head)) throw new Refusal(`${target} has moved on, and git.update = "rebase" is not implemented yet`)
  if (conflicts.length && update === 'none') throw new Refusal(`conflict in ${conflicts.join(', ')}, and resolving it with git.update = "none" is not implemented yet`)
  if (conflicts.length) {
    throw new Refusal(`conflict with ${target} in ${conflicts.join(', ')}; nothing was changed. In ${root} run "${USER_GIT} merge ${target}", resolve it, git add the files, run "${USER_GIT} commit --no-edit" and land again`)
  }

  if (commits === 'tidy' || (commits === 'squash' && via === 'local')) throw new Refusal(`git.commits = "${commits}" is not implemented yet`)
  if (via === 'pr') {
    const flag = commits === 'squash' ? '--squash' : merge_commit ? '--merge' : '--rebase'
    return `gh pr merge ${Bun.$.escape(branch)} ${flag} --match-head-commit ${head}`
  }

  const pushNext = remote && !push_deploys && allow.includes('push')
  const serverBase = `refs/remotes/${remote}/${base}`
  if (pushNext && exists(root, serverBase) && ![targetSha, head].some((sha) => isAncestor(root, serverBase, sha))) {
    throw new Refusal(`${remote}/${base} has commits that ${base} lacks, so a push would be rejected; nothing was changed. Update ${base} from ${remote} first, then land again`)
  }

  const clone = git(root, ['worktree', 'list', '--porcelain']).split('\n\n').find((entry) => entry.split('\n').includes(`branch refs/heads/${base}`))?.split('\n')[0]?.slice('worktree '.length)
  if (!clone) throw new Refusal(`${base} is not checked out in any worktree; check it out in the main clone and land again`)

  const sign = tryGit(root, ['config', '--type=bool', 'commit.gpgsign']).out === 'true' ? ['-S'] : []
  const result = merge_commit ? git(root, ['commit-tree', ...sign, tree, '-p', targetSha, '-p', head, '-m', `Merge branch '${branch}'`]) : head
  const moved = tryGit(clone, ['merge', '--ff-only', '--no-overwrite-ignore', result])
  const baseMoved = !moved.ok && git(root, ['rev-parse', '--verify', `${base}^{commit}`]) !== targetSha
  if (baseMoved && attempts > 1) return land(root, config, attempts - 1)
  if (!moved.ok) throw new Refusal(baseMoved ? `${base} keeps moving, land again` : `${clone} was left as it was; do not move, stash or commit these files yourself, have their owner clear them, then land again: ${moved.err}`)

  const followed = tryGit(root, ['merge', '--ff-only', '--no-overwrite-ignore', result])
  const landed = `landed ${branch} into ${base} as ${result}${followed.ok ? '' : `, but ${branch} did not follow: ${followed.err}`}`
  if (!pushNext) return landed
  return `${landed}\nnext, without asking: git -C ${Bun.$.escape(clone)} push --no-follow-tags ${Bun.$.escape(remote)} ${result}:refs/heads/${Bun.$.escape(base)}`
}

function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  return tryGit(root, ['merge-base', '--is-ancestor', ancestor, descendant]).ok
}

function exists(root: string, ref: string): boolean {
  return tryGit(root, ['show-ref', '--verify', '--quiet', ref]).ok
}

function git(cwd: string, args: string[]): string {
  const result = tryGit(cwd, args)
  if (!result.ok) throw new Refusal(result.err)
  return result.out
}

function tryGit(cwd: string, args: string[], timeout?: number) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(['git', '-C', cwd, ...args], { env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeout })
  return { ok: exitCode === 0, out: stdout.toString().trimEnd(), err: stderr.toString().trim() }
}

try {
  main()
} catch (error) {
  if (!(error instanceof Refusal)) throw error
  console.error(`git-flow: ${error.message}`)
  process.exit(1)
}
