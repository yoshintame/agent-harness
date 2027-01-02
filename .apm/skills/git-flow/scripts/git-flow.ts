#!/usr/bin/env bun
import { Database, SQLiteError } from 'bun:sqlite'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import { parseArgs } from 'node:util'

import { findPersonalFiles, parseToml, Refusal } from './personal-rules.ts'

const CONFIG_PATH = '.agents/project.toml'
const QUEUE_WAIT_MS = { landing: 60_000, push: 15_000 }
const PUSH_TIMEOUT_MS = 60_000
const ANSWER_TIMEOUT_MS = 8_000
const SSH_LIMITS = '-o BatchMode=yes -o ConnectTimeout=5'
const AGENT_SIGNS = existsSync(join(homedir(), '.config/agent-github/gitconfig'))
const USER_GIT = AGENT_SIGNS ? 'git' : 'env -u GIT_CONFIG_GLOBAL git'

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

const { GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ...env } = process.env
if (!AGENT_SIGNS) delete env.GIT_CONFIG_GLOBAL

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { repo: { type: 'string', short: 'C', default: '.' }, 'user-asked': { type: 'boolean', default: false } },
  })
  const [command, argument] = positionals
  const root = git(values.repo, ['rev-parse', '--show-toplevel'])
  if (command === 'comments') return refuseAddedComments(root, readFileSync(0, 'utf8'))
  if (command === 'check') return checkFile(argument ?? join(root, CONFIG_PATH), getRemote(root))

  const config = loadConfig(root, command === 'after-commit' ? undefined : warnMissing)
  if (command === 'rules' && argument) return printRules(root, config, argument)
  if (command === 'after-commit') return runAfterCommit(root, config)
  if (command !== 'land') throw new Refusal('usage: git-flow.ts [-C <repo>] rules start|commit|land | land [--user-asked] | check [<path>] | comments < <diff>')

  if (!config.allow.includes('merge') && !values['user-asked']) {
    throw new Refusal('"merge" is missing from git.allow; show the branch and stop, or pass --user-asked if the user asked to land it')
  }
  console.log(landInTurn(root, config))
}

function loadConfig(root: string, onMissing?: (source: string) => void) {
  const remote = getRemote(root)
  const defaultBranch = getDefaultBranch(root, remote)
  const onServer = readFrom(root, `${remote}/${defaultBranch}`, remote)
  const onLocal = onServer && onServer.via !== 'local' ? undefined : readFrom(root, `${defaultBranch}`, remote)
  const rules = onLocal ?? onServer ?? readPersonal(root, remote, onMissing) ?? parseRules('', '', remote)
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

function warnMissing(source: string): void {
  console.error(`WARNING: skipped ${source}, a dangling link; if it covers this repository, a broader rule file may now give it more rights`)
}

function readPersonal(root: string, remote?: string, onMissing?: (source: string) => void): Rules | undefined {
  const file = findPersonalFiles((...args) => tryGit(root, args).out, onMissing).find(({ rules }) => rules.git)
  return file && parseRules(file.text, file.source, remote)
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

function pushesBase({ remote, push_deploys, allow }: Config): boolean {
  return Boolean(remote) && !push_deploys && allow.includes('push')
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
  const next = describeAfterCommit(config, git(root, ['branch', '--show-current']))
  console.log(`base: ${config.base ?? 'unknown'}`)
  console.log(`format: ${commitlint ? `commitlint, see ${commitlint}` : (config.commit_format ?? 'not set, follow the recent commits')}`)
  if (config.commit_notes) console.log(`notes: ${config.commit_notes}`)
  console.log(`after the commit: ${next ?? 'nothing, the commit stays local'}`)
}

function describeAfterCommit(config: Config, branch: string): string | undefined {
  const { after_commit, base, remote } = config
  const publishes = after_commit === 'land' && pushesBase(config)
  if (publishes && branch === base) return `the script pushes ${base} to ${remote}`
  if (after_commit === 'none' || !isWorkBranch(branch, config)) return undefined
  if (after_commit === 'push') return `the script pushes this branch to ${remote}`
  return `the script merges this branch into ${base}${publishes ? ` and pushes ${base} to ${remote}` : ''}`
}

function printLandRules({ base, via, review, allow, push_deploys }: Config): void {
  console.log(`base: ${base ?? 'unknown'}`)
  console.log(`via: ${via === 'pr' ? 'pull request' : 'local merge'}`)
  console.log(`independent review of the exact SHA: ${review ? 'required' : 'not required'}`)
  console.log(`allowed without asking: ${allow.join(', ') || 'nothing, show the branch and stop'}`)
  if (push_deploys) console.log(`deploy: a push to ${base} deploys, ask the user first`)
}

function runAfterCommit(root: string, config: Config): void {
  const { after_commit, base, remote } = config
  const branch = git(root, ['branch', '--show-current'])
  if (!describeAfterCommit(config, branch)) return

  try {
    if (after_commit === 'push') {
      const pushed = tryGit(root, ['push', '--no-follow-tags', String(remote), `HEAD:refs/heads/${branch}`], PUSH_TIMEOUT_MS)
      if (!pushed.ok) throw new Refusal(`push failed, the next one will send everything: ${pushed.err || 'timed out'}`)
      console.log(`pushed ${branch} to ${remote}`)
      return
    }
    if (branch !== base) console.log(landInTurn(root, config, true))
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    console.error(`WARNING: the commit is kept in ${branch}, but ${after_commit} did not happen: ${error.message}`)
    return
  }

  if (!pushesBase(config)) return
  try {
    console.log(inTurn(root, 'push', () => publishBase(root, config)))
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    console.error(`WARNING: the commit is in ${base}, but ${base} is not on ${remote} yet, the next commit sends it: ${error.message}`)
  }
}

function publishBase(root: string, config: Config, attempts = 2): string {
  const { base, remote } = config
  const ref = `refs/heads/${base}`
  const mayPush = () => describeAfterCommit(loadConfig(root), String(base))
  const refused = `${base} stays local: its rules do not allow the push`
  if (!mayPush()) return refused

  const listed = tryNetwork(root, ['ls-remote', String(remote), ref], ANSWER_TIMEOUT_MS)
  if (!listed.ok) throw new Refusal(listed.err.split('\n')[0] || `${remote} did not answer in time`)

  const server = listed.out.split('\t')[0]
  if (server) {
    fetchServerBase(root, config, server)
    inTurn(root, 'landing', () => {
      if (mayPush()) mergeServerBase(root, config, server)
    })
  }
  const sha = git(root, ['rev-parse', ref])
  const published = `${base} is on ${remote} as ${sha}`
  if (sha === server) return published
  if (!mayPush()) return refused

  const pushed = tryNetwork(root, ['push', '--porcelain', '--no-follow-tags', String(remote), `${sha}:${ref}`], PUSH_TIMEOUT_MS)
  if (pushed.ok) return published
  const rejected = pushed.out.split('\n').find((line) => line.startsWith('!'))
  if (rejected && attempts > 1) return publishBase(root, config, attempts - 1)
  if (!rejected) throw new Refusal(pushed.err.split('\n')[0] || 'the push timed out')
  const remarks = pushed.err.split('\n').filter((line) => /^remote:\s*\S/.test(line))
  throw new Refusal([rejected.split('\t')[2], ...remarks.map((line) => line.trimEnd())].join('\n'))
}

function fetchServerBase(root: string, { base, remote }: Config, server: string): void {
  const hasServer = () => tryGit(root, ['cat-file', '-e', `${server}^{commit}`]).ok
  if (!hasServer()) {
    const fetched = tryNetwork(root, ['fetch', '--quiet', '--no-tags', String(remote), String(base)], PUSH_TIMEOUT_MS)
    if (!hasServer()) throw new Refusal(fetched.err.split('\n')[0] || 'the fetch timed out')
  }
}

function mergeServerBase(root: string, config: Config, server: string): void {
  const { base, remote } = config
  const local = git(root, ['rev-parse', `refs/heads/${base}`])
  if (isAncestor(root, server, local)) return
  const { tree, conflicts } = mergeTrees(root, local, server)
  if (conflicts.length) {
    throw new Refusal(`conflict with ${remote}/${base} in ${conflicts.join(', ')}; nothing was changed. Run "${mergeCommand(root, config)}", resolve it, git add the files and run "${USER_GIT} commit --no-edit" there`)
  }

  const result = isAncestor(root, local, server) ? server : createMerge(root, tree, [local, server], `Merge remote-tracking branch '${remote}/${base}'`)
  const moved = moveBase(root, config, findBaseClone(root, config), local, result, 'the next commit sends it once they are free')
  if (moved) tryGit(root, ['merge', '--ff-only', '--no-overwrite-ignore', result])
}

function landInTurn(root: string, config: Config, afterCommit = false): string {
  if (config.via === 'pr') return land(root, config, afterCommit)
  return inTurn(root, 'landing', () => {
    if (loadConfig(root).text !== config.text) throw new Refusal('the git rules of this repository have just changed; the next commit or land follows the new ones')
    return land(root, config, afterCommit)
  }, '; nothing was changed, the next commit or land tries again')
}

function inTurn<T>(root: string, queue: keyof typeof QUEUE_WAIT_MS, run: () => T, advice = ''): T {
  const path = join(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']), `git-flow-${queue}-queue`)
  const wait = Number(env.GIT_FLOW_WAIT_MS) || QUEUE_WAIT_MS[queue]
  let lock: Database | undefined
  try {
    lock = new Database(path)
    for (const step of [`PRAGMA busy_timeout = ${wait}`, 'PRAGMA journal_mode = MEMORY', 'BEGIN EXCLUSIVE']) lock.run(step)
    return run()
  } catch (error) {
    if (!(error instanceof SQLiteError)) throw error
    const reason = error.code === 'SQLITE_BUSY' ? `waited ${wait / 1000} s for another ${queue} in this repository` : `cannot lock ${path}: ${error.message}`
    throw new Refusal(`${reason}${advice}`)
  } finally {
    lock?.close()
  }
}

function land(root: string, config: Config, afterCommit = false, attempts = 5): string {
  const { work, via, base, remote, commits, update, merge_commit } = config
  const branch = git(root, ['branch', '--show-current'])
  if (!base) throw new Refusal(`cannot tell the default branch, try git remote set-head ${remote} --auto`)
  if (work === 'trunk' || !isWorkBranch(branch, config)) throw new Refusal(`nothing to land: ${branch || 'a detached HEAD'} is not a work branch`)

  const target = via === 'pr' ? `${remote}/${base}` : base
  const targetSha = git(root, ['rev-parse', '--verify', `${target}^{commit}`])
  const head = git(root, ['rev-parse', 'HEAD'])
  if (isAncestor(root, head, targetSha)) return `nothing to land: ${target} already contains ${branch}`
  readFrom(root, head, remote)

  const { tree, conflicts } = mergeTrees(root, targetSha, head)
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

  const clone = findBaseClone(root, config)
  const printsPush = !afterCommit && pushesBase(config)
  const serverBase = `refs/remotes/${remote}/${base}`
  if (printsPush && exists(root, serverBase) && ![targetSha, head].some((sha) => isAncestor(root, serverBase, sha))) {
    throw new Refusal(`${remote}/${base} has commits that ${base} lacks, so a push would be rejected; nothing was changed. Run "${mergeCommand(clone, config)}", then land again`)
  }

  const result = merge_commit ? createMerge(root, tree, [targetSha, head], `Merge branch '${branch}'`) : head
  if (!moveBase(root, config, clone, targetSha, result, 'then land again')) {
    if (attempts > 1) return land(root, config, afterCommit, attempts - 1)
    throw new Refusal(`${base} keeps moving, land again`)
  }

  const followed = tryGit(root, ['merge', '--ff-only', '--no-overwrite-ignore', result])
  const landed = `landed ${branch} into ${base} as ${result}${followed.ok ? '' : `, but ${branch} did not follow: ${followed.err}`}`
  if (!printsPush) return landed
  return `${landed}\nnext, without asking: git -C ${Bun.$.escape(clone)} push --no-follow-tags ${Bun.$.escape(remote)} ${result}:refs/heads/${Bun.$.escape(base)}`
}

function findBaseClone(root: string, { base }: Config): string {
  const clone = git(root, ['worktree', 'list', '--porcelain']).split('\n\n').find((entry) => entry.split('\n').includes(`branch refs/heads/${base}`))?.split('\n')[0]?.slice('worktree '.length)
  if (!clone) throw new Refusal(`${base} is not checked out in any worktree; check it out in the main clone and land again`)
  return clone
}

function mergeCommand(clone: string, { remote, base }: Config): string {
  return `${USER_GIT} -C ${Bun.$.escape(clone)} merge ${Bun.$.escape(`${remote}/${base}`)}`
}

function mergeTrees(root: string, ours: string, theirs: string) {
  const merged = tryGit(root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', ours, theirs])
  const [tree = '', ...conflicts] = merged.out.split('\n')
  if (!merged.ok && !conflicts.length) throw new Refusal(merged.err)
  return { tree, conflicts }
}

function createMerge(root: string, tree: string, parents: string[], message: string): string {
  const sign = tryGit(root, ['config', '--type=bool', 'commit.gpgsign']).out === 'true' ? ['-S'] : []
  const created = tryGit(root, ['commit-tree', ...sign, tree, ...parents.flatMap((sha) => ['-p', sha]), '-m', message], ANSWER_TIMEOUT_MS)
  if (!created.ok) throw new Refusal(created.err || 'signing the merge timed out')
  return created.out
}

function moveBase(root: string, { base }: Config, clone: string, from: string, to: string, next: string): boolean {
  const moved = tryGit(clone, ['merge', '--ff-only', '--no-overwrite-ignore', to])
  if (moved.ok) return true
  if (git(root, ['rev-parse', '--verify', `${base}^{commit}`]) !== from) return false
  throw new Refusal(`${clone} was left as it was; do not move, stash or commit these files yourself, have their owner clear them, ${next}: ${moved.err}`)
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

function tryNetwork(root: string, args: string[], timeout: number) {
  const ssh = env.GIT_SSH_COMMAND || tryGit(root, ['config', 'core.sshCommand']).out || 'ssh'
  return tryGit(root, args, timeout, { GIT_ASKPASS: '', GIT_SSH_COMMAND: `${ssh} ${SSH_LIMITS}` })
}

function tryGit(cwd: string, args: string[], timeout?: number, extraEnv?: Record<string, string>) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(['git', '-C', cwd, ...args], { env: { ...env, GIT_TERMINAL_PROMPT: '0', ...extraEnv }, timeout })
  return { ok: exitCode === 0, out: stdout.toString().trimEnd(), err: stderr.toString().trim() }
}

try {
  main()
} catch (error) {
  if (!(error instanceof Refusal)) throw error
  console.error(`git-flow: ${error.message}`)
  process.exit(1)
}
