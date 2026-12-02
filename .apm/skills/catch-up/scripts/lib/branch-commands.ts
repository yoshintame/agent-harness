export interface Invocation {
  tool: 'git' | 'wt'
  sub: string
  args: string[]
}

export type OutputMarker = 'commit' | 'create'

const PREFIX_WORDS = new Set(['sudo', 'env', 'command', 'exec', 'time', 'nohup'])
const GLOBAL_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--config'])
const GIT_WRITE_SUBCOMMANDS = new Set(['commit', 'merge', 'cherry-pick', 'rebase', 'checkout', 'switch', 'commit-atomic'])
const CHECKOUT_NEW = new Set(['-b', '-B', '--orphan'])
const SWITCH_NEW = new Set(['-c', '-C', '--create', '--force-create', '--orphan'])
const BRANCH_RENAME_OR_COPY = new Set(['-m', '-M', '--move', '-c', '-C', '--copy'])
const WORKTREE_NEW = new Set(['-b', '-B'])
const WT_CREATE_FLAGS = new Set(['-c', '--create'])
const WT_SWITCH_VALUE_OPTIONS = new Set(['-b', '--base', '-x', '--execute'])
const BRANCH_CHAR = '[a-z0-9_-]'

export function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function shellSegments(cmd: string): string[][] {
  const segments: string[][] = [[]]
  let word = ''
  let inWord = false
  const endWord = () => {
    if (inWord) segments.at(-1)!.push(word)
    word = ''
    inWord = false
  }
  const endSegment = () => {
    endWord()
    if (segments.at(-1)!.length > 0) segments.push([])
  }
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1)
      word += cmd.slice(i + 1, end < 0 ? undefined : end)
      inWord = true
      i = end < 0 ? cmd.length : end
    } else if (c === '"') {
      inWord = true
      for (i++; i < cmd.length && cmd[i] !== '"'; i++) {
        if (cmd[i] === '\\' && i + 1 < cmd.length) i++
        word += cmd[i]
      }
    } else if (c === '\\' && i + 1 < cmd.length) {
      if (cmd[i + 1] !== '\n') word += cmd[i + 1]
      inWord = true
      i++
    } else if (c === '\n' || ';&|()`'.includes(c)) {
      endSegment()
    } else if (/\s/.test(c)) {
      endWord()
    } else {
      word += c
      inWord = true
    }
  }
  endWord()
  return segments.filter((s) => s.length > 0)
}

const ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s
const VARIABLE_RE = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/

function invocationOf(tokens: readonly string[], vars: ReadonlyMap<string, string>): Invocation | null {
  let i = 0
  while (i < tokens.length && (ASSIGNMENT_RE.test(tokens[i]!) || PREFIX_WORDS.has(tokens[i]!))) i++
  const raw = tokens[i]
  const variable = raw?.match(VARIABLE_RE)
  const word = (variable ? vars.get(variable[1] ?? variable[2]!) : raw)?.split('/').pop()
  if (word?.startsWith('git-')) return { tool: 'git', sub: word.slice('git-'.length), args: tokens.slice(i + 1) }
  if (word !== 'git' && word !== 'wt') return null
  for (i++; i < tokens.length && tokens[i]!.startsWith('-'); i++) {
    if (GLOBAL_VALUE_OPTIONS.has(tokens[i]!)) i++
  }
  const sub = tokens[i]
  return sub === undefined ? null : { tool: word, sub, args: tokens.slice(i + 1) }
}

export function invocations(cmd: string): Invocation[] {
  const vars = new Map<string, string>()
  return shellSegments(cmd).flatMap((tokens) => {
    const assignments = tokens.map((t) => t.match(ASSIGNMENT_RE))
    if (assignments.every((m) => m !== null)) {
      for (const m of assignments) vars.set(m![1]!, m![2]!)
      return []
    }
    return invocationOf(tokens, vars) ?? []
  })
}

function valuesOf(args: readonly string[], names: ReadonlySet<string>): string[] {
  const found: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const eq = arg.indexOf('=')
    if (arg.startsWith('--') && eq > 0 && names.has(arg.slice(0, eq))) found.push(arg.slice(eq + 1))
    else if (names.has(arg) && i + 1 < args.length) found.push(args[++i]!)
  }
  return found
}

function positionals(args: readonly string[], valueOptions: ReadonlySet<string> = new Set()): string[] {
  const found: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') break
    if (valueOptions.has(arg)) i++
    else if (!arg.startsWith('-')) found.push(arg)
  }
  return found
}

function createdBy(inv: Invocation): string[] {
  if (inv.tool === 'wt') {
    if (inv.sub !== 'switch' || !inv.args.some((a) => WT_CREATE_FLAGS.has(a))) return []
    return positionals(inv.args, WT_SWITCH_VALUE_OPTIONS).slice(0, 1)
  }
  switch (inv.sub) {
    case 'checkout':
      return valuesOf(inv.args, CHECKOUT_NEW)
    case 'switch':
      return valuesOf(inv.args, SWITCH_NEW)
    case 'branch':
      return inv.args.some((a) => BRANCH_RENAME_OR_COPY.has(a)) ? positionals(inv.args).slice(-1) : []
    case 'worktree':
      return inv.args[0] === 'add' ? valuesOf(inv.args.slice(1), WORKTREE_NEW) : []
    default:
      return []
  }
}

export function createdBranches(cmd: string): string[] {
  return invocations(cmd).flatMap(createdBy)
}

export function writesBranch(cmd: string): boolean {
  return invocations(cmd).some((inv) => inv.tool === 'wt' || GIT_WRITE_SUBCOMMANDS.has(inv.sub))
}

export function outputMarker(output: string, branch: string): OutputMarker | null {
  const name = escapeRe(branch)
  if (new RegExp(`^\\[${name}( \\(root-commit\\))? [0-9a-f]{7,}\\]`, 'm').test(output)) return 'commit'
  if (new RegExp(`^Switched to a new branch '${name}'$`, 'm').test(output)) return 'create'
  return null
}

export interface BranchMatcher {
  tokens: string[]
  match(lower: string): string[]
}

export function branchMatcher(branches: readonly string[]): BranchMatcher {
  const entries = branches.map((branch) => {
    const tokens = [...new Set([branch.toLowerCase(), branch.replaceAll('/', '-').toLowerCase()])]
    const patterns = tokens.map((t) => new RegExp(`(?<!${BRANCH_CHAR})${escapeRe(t)}(?!${BRANCH_CHAR}|\\.${BRANCH_CHAR})`))
    return { branch, tokens, patterns }
  })
  return {
    tokens: entries.flatMap((e) => e.tokens),
    match: (lower) => entries.filter((e) => e.patterns.some((p) => p.test(lower))).map((e) => e.branch),
  }
}
