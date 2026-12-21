import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const HOOK_COMMIT = '9881898'
const repo = resolve(import.meta.dir, '..')
const skills = join(repo, '.apm', 'skills')
const successor = join(skills, 'handoff-continue', 'scripts', 'successor.ts')
const create = join(skills, 'handoff-create', 'scripts', 'handoff-create.ts')
const fakePaseo = resolve(import.meta.dir, 'fixtures', 'fake-paseo-cli.ts')
const SOURCE_SESSION = '11111111-1111-4111-8111-111111111111'
const SECOND_SESSION = '55555555-5555-4555-8555-555555555555'
const W1 = 'wks_aaaa1111'

type PlanName = (prompt: string, agentTitle: string | undefined, promptTitle: string | undefined) => unknown
type PromptTitle = (prompt: string) => string | undefined

const hookAvailable = Bun.spawnSync(['git', '-C', repo, 'cat-file', '-e', `${HOOK_COMMIT}^{commit}`]).exitCode === 0
let hookDir = ''
let planName: PlanName
let promptDerivedTitle: PromptTitle
let root = ''
let cwd = ''

beforeAll(async () => {
  if (!hookAvailable) return
  hookDir = realpathSync(mkdtempSync(join(tmpdir(), 'handoff-hook-')))
  mkdirSync(join(hookDir, 'scripts', 'lib'), { recursive: true })
  for (const file of ['scripts/session-namer.ts', 'scripts/lib/session-name.ts']) {
    const show = Bun.spawnSync(['git', '-C', repo, 'show', `${HOOK_COMMIT}:.apm/skills/rename-session/${file}`], { stdout: 'pipe' })
    writeFileSync(join(hookDir, file), show.stdout)
  }
  planName = (await import(join(hookDir, 'scripts', 'session-namer.ts'))).planName
  promptDerivedTitle = (await import(join(hookDir, 'scripts', 'lib', 'session-name.ts'))).promptDerivedTitle
})

afterAll(() => {
  if (hookDir) rmSync(hookDir, { recursive: true, force: true })
})

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'handoff-hook-run-')))
  cwd = join(root, 'work', 'my repo')
  for (const dir of [join(root, 'home'), join(root, 'paseo', 'projects'), join(root, 'bin'), cwd]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(root, 'bin', 'paseo'), `#!/bin/sh\nexec "${process.execPath}" "${fakePaseo}" "$@"\n`)
  chmodSync(join(root, 'bin', 'paseo'), 0o755)
  const workspaces = [{ workspaceId: W1, cwd: '/synthetic/repo', title: null }]
  writeFileSync(join(root, 'paseo', 'fake-state.json'), JSON.stringify({ workspaces, agents: [{ id: 'agent-src', name: '🔴 test-task', workspaceId: W1, labels: {}, archivedAt: null }] }))
  writeFileSync(join(root, 'paseo', 'projects', 'workspaces.v2.json'), JSON.stringify(workspaces))
  writeRecord('agent-src', SOURCE_SESSION)
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

function writeRecord(id: string, sessionId: string): void {
  const dir = join(root, 'paseo', 'agents', 'synthetic')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, persistence: { nativeHandle: sessionId } }))
}

function exec(args: string[], session: Record<string, string>) {
  const env = {
    PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
    HOME: join(root, 'home'),
    PASEO_HOME: join(root, 'paseo'),
    PASEO_LISTEN: '127.0.0.1:43311',
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
    CODEX_HOME: join(root, 'codex'),
    ...session,
  }
  const proc = Bun.spawnSync([process.execPath, ...args], { cwd, env, stdout: 'pipe', stderr: 'pipe' })
  if (proc.exitCode !== 0) throw new Error(`${args.join(' ')} failed: ${proc.stderr.toString()}`)
  return proc.stdout.toString()
}

function continueFrom(slug: string, session: Record<string, string>): string {
  const [path] = exec([successor, 'create', slug], session).trimEnd().split('\n') as [string]
  writeFileSync(path, readFileSync(path, 'utf8').replace('<!-- handoff body -->', '# Init: synthetic'))
  exec([successor, 'launch', path], session)
  const calls = readFileSync(join(root, 'paseo', 'fake-calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[])
  return calls.filter((args) => args[0] === 'run').at(-1)!.at(-1)!
}

test.skipIf(!hookAvailable)('the hook names two successive continuations from launch prompts with spaced paths', () => {
  const first = continueFrom('continue-test-task', { CLAUDE_CODE_SESSION_ID: SOURCE_SESSION, PASEO_AGENT_ID: 'agent-src' })
  expect(first).toMatch(/^\/handoff-pickup ".* .*"$/)
  expect(planName(first, '🔴 test-task #2', promptDerivedTitle(first))).toEqual({ kind: 'handoff', name: '🔴 test-task #2', workspaceTitle: 'test-task' })

  writeRecord('agent-1', SECOND_SESSION)
  const second = continueFrom('continue-test-task-again', { CLAUDE_CODE_SESSION_ID: SECOND_SESSION, PASEO_AGENT_ID: 'agent-1' })
  expect(planName(second, '🔴 test-task #3', promptDerivedTitle(second))).toEqual({ kind: 'handoff', name: '🔴 test-task #3', workspaceTitle: 'test-task' })
})

test.skipIf(!hookAvailable)('the hook reads a Codex prompt and a plain handoff-create pickup line', () => {
  const codex = continueFrom('continue-test-task', { CODEX_THREAD_ID: SOURCE_SESSION, PASEO_AGENT_ID: 'agent-src' })
  expect(codex.startsWith('$handoff-pickup "')).toBe(true)
  expect(planName(codex, '🔴 test-task #2', promptDerivedTitle(codex))).toEqual({ kind: 'handoff', name: '🔴 test-task #2', workspaceTitle: 'test-task' })

  const plain = exec([create, 'review-upload-flow'], { CLAUDE_CODE_SESSION_ID: SOURCE_SESSION }).trimEnd().split('\n')[1]!
  expect(planName(plain, undefined, promptDerivedTitle(plain))).toEqual({ kind: 'handoff', name: '🔴 review-upload-flow', workspaceTitle: 'review-upload-flow' })
})
