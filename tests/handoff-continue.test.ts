import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const skills = resolve(import.meta.dir, '..', '.apm', 'skills')
const successor = join(skills, 'handoff-continue', 'scripts', 'successor.ts')
const pickup = join(skills, 'handoff-pickup', 'scripts', 'handoff-pickup.ts')
const fakePaseo = resolve(import.meta.dir, 'fixtures', 'fake-paseo-cli.ts')

const SOURCE_SESSION = '11111111-1111-4111-8111-111111111111'
const SUCCESSOR_SESSION = '55555555-5555-4555-8555-555555555555'
const OUTSIDER_SESSION = '66666666-6666-4666-8666-666666666666'
const BODY = '# Init: continue test-task\n\nSynthetic body.\n'

interface Agent {
  id: string
  name: string | null
  workspaceId: string
  labels: Record<string, string>
  archivedAt: string | null
  sessionId?: string
}

interface Workspace {
  workspaceId: string
  cwd: string
  title: string | null
}

let root: string
let home: string
let paseoHome: string
let cwd: string
let bin: string
let port = 41000 + Math.floor(Math.random() * 1000)

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'handoff-continue-')))
  home = join(root, 'home')
  paseoHome = join(root, 'paseo')
  cwd = join(root, 'work', 'repo')
  bin = join(root, 'bin')
  for (const d of [home, paseoHome, cwd, bin, join(root, 'claude'), join(root, 'codex')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(bin, 'paseo'), `#!/bin/sh\nexec "${process.execPath}" "${fakePaseo}" "$@"\n`)
  chmodSync(join(bin, 'paseo'), 0o755)
  port += 1
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

function seed(workspaces: Workspace[], agents: Agent[], extra: Record<string, unknown> = {}): void {
  writeFileSync(join(paseoHome, 'fake-state.json'), JSON.stringify({ workspaces, agents: agents.map(({ sessionId: _, ...a }) => a), ...extra }))
  mkdirSync(join(paseoHome, 'projects'), { recursive: true })
  writeFileSync(join(paseoHome, 'projects', 'workspaces.v2.json'), JSON.stringify(workspaces.map((w) => ({ ...w, displayName: 'main', archivedAt: null }))))
  for (const agent of agents) writeAgentRecord(agent.id, agent.sessionId ?? null)
}

function writeAgentRecord(id: string, sessionId: string | null, config?: Record<string, string>): void {
  const dir = join(paseoHome, 'agents', cwd.replaceAll('/', '-'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, persistence: sessionId === null ? null : { provider: 'claude', sessionId, nativeHandle: sessionId }, config }))
}

function state(): { agents: Agent[]; workspaces: Workspace[] } {
  return JSON.parse(readFileSync(join(paseoHome, 'fake-state.json'), 'utf8'))
}

function calls(): string[][] {
  const file = join(paseoHome, 'fake-calls.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
}

function runCalls(): string[][] {
  return calls().filter((args) => args[0] === 'run')
}

function env(session: Record<string, string>): Record<string, string> {
  return {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    HOME: home,
    PASEO_HOME: paseoHome,
    PASEO_LISTEN: `127.0.0.1:${port}`,
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
    CODEX_HOME: join(root, 'codex'),
    ...session,
  }
}

function exec(script: string, args: string[], session: Record<string, string>) {
  const proc = Bun.spawnSync([process.execPath, script, ...args], { cwd, env: env(session), stdout: 'pipe', stderr: 'pipe' })
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

const sourceSession = (agentId = 'agent-src', workspaceId?: string) => ({
  CLAUDE_CODE_SESSION_ID: SOURCE_SESSION,
  PASEO_AGENT_ID: agentId,
  ...(workspaceId === undefined ? {} : { PASEO_WORKSPACE_ID: workspaceId }),
})

function createHandoff(slug: string, session: Record<string, string>, args: string[] = []): { path: string; name: string } {
  const r = exec(successor, ['create', slug, ...args], session)
  if (r.code !== 0) throw new Error(`create failed (${r.code}): ${r.stderr}`)
  const [path, name] = r.stdout.trimEnd().split('\n')
  return { path: path!, name: name! }
}

function writeBody(path: string): void {
  writeFileSync(path, readFileSync(path, 'utf8').replace('<!-- handoff body -->', BODY))
}

function fmLines(path: string): string[] {
  return readFileSync(path, 'utf8').split('---\n')[1]!.trimEnd().split('\n')
}

const W1 = 'wks_aaaa1111'
const W2 = 'wks_bbbb2222'
const titled = (workspaceId: string, title: string | null = 'test-task'): Workspace => ({ workspaceId, cwd: '/synthetic/repo', title })
const agent = (id: string, name: string | null, workspaceId: string, sessionId?: string): Agent => ({ id, name, workspaceId, labels: {}, archivedAt: null, sessionId })

describe('two continuations', () => {
  test('number from the existing task agents: #2, then #3 from the successor', () => {
    seed([titled(W1)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])

    const first = createHandoff('continue-test-task', sourceSession())
    expect(first.name).toBe('🔴 test-task #2')
    expect(fmLines(first.path).slice(3)).toEqual(['workspace_id: "wks_aaaa1111"', 'successor_name: "🔴 test-task #2"'])
    writeBody(first.path)

    const launched = exec(successor, ['launch', first.path], sourceSession())
    expect(launched.code).toBe(0)
    expect(JSON.parse(launched.stdout)).toEqual({ agentId: 'agent-1', workspaceId: W1, name: '🔴 test-task #2', provider: 'claude', settings: {}, paseoDefaults: ['model', 'mode', 'thinking'], workspaceTitle: null })
    const labels = state().agents.find((a) => a.id === 'agent-1')!.labels
    const key = labels.handoff!
    expect(key).toMatch(/^[0-9a-f]{16}$/)
    expect(labels).toEqual({ handoff: key })
    expect(runCalls()).toEqual([
      ['run', '--workspace', W1, '--title', '🔴 test-task #2', '--provider', 'claude', '--label', `handoff=${key}`, '--no-wait', '--json', `/handoff-pickup ${first.path}`],
    ])
    expect(calls().some((args) => args[0] === 'workspace' && args[1] === 'rename')).toBe(false)

    writeAgentRecord('agent-1', SUCCESSOR_SESSION)
    const asSuccessor = { CLAUDE_CODE_SESSION_ID: SUCCESSOR_SESSION, PASEO_AGENT_ID: 'agent-1', PASEO_WORKSPACE_ID: W1 }
    expect(exec(pickup, [first.path], asSuccessor).code).toBe(0)

    const second = createHandoff('continue-test-task-again', asSuccessor)
    expect(second.name).toBe('🔴 test-task #3')
    writeBody(second.path)
    expect(exec(successor, ['launch', second.path], asSuccessor).code).toBe(0)

    expect(state().agents.map((a) => [a.name, a.workspaceId])).toEqual([
      ['🔴 test-task', W1],
      ['🔴 test-task #2', W1],
      ['🔴 test-task #3', W1],
    ])
    expect(state().workspaces).toEqual([titled(W1)])
  })

  test('archived agents, other status emoji and legacy typed names count toward the number', () => {
    seed(
      [titled(W1)],
      [
        agent('agent-src', '🔴 groom/test-task', W1, SOURCE_SESSION),
        { ...agent('agent-old', '🟢 test-task #4', W1), archivedAt: '2026-12-01T00:00:00.000Z' },
        agent('agent-other', '🔴 other-task #9', W1),
      ],
    )
    expect(createHandoff('next', sourceSession()).name).toBe('🔴 test-task #5')
  })

  test('a legacy typed agent name gives the task name when the workspace has no title', () => {
    seed([titled(W1, null)], [agent('agent-src', '🔴 groom/test-task', W1, SOURCE_SESSION)])
    const { name, path } = createHandoff('next', sourceSession())

    expect(name).toBe('🔴 test-task #2')
    expect(fmLines(path).slice(3)).toEqual([`workspace_id: "${W1}"`, 'successor_name: "🔴 test-task #2"', 'workspace_title: "test-task"'])
  })

  test('a Codex source launches a Codex successor with $handoff-pickup', () => {
    seed([titled(W1)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])
    const codex = { CODEX_THREAD_ID: SOURCE_SESSION, PASEO_AGENT_ID: 'agent-src' }
    const { path } = createHandoff('continue-test-task', codex)
    writeBody(path)

    expect(exec(successor, ['launch', path], codex).code).toBe(0)
    const run = runCalls()[0]!
    expect(run.slice(5, 7)).toEqual(['--provider', 'codex'])
    expect(run.at(-1)).toBe(`$handoff-pickup ${path}`)
  })
})

describe('successor settings', () => {
  const CONFIG = { model: 'claude-opus-5-6', modeId: 'auto', thinkingOptionId: 'high' }
  const NONE = { settings: {}, paseoDefaults: ['model', 'mode', 'thinking'] }

  function launchWith(config: Record<string, string>, session: Record<string, string> = sourceSession(), args: string[] = []) {
    seed([titled(W1)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])
    const { path } = createHandoff('continue-test-task', session)
    writeBody(path)
    writeAgentRecord('agent-src', SOURCE_SESSION, config)
    const r = exec(successor, ['launch', path, ...args], session)
    expect(r.code).toBe(0)
    const { settings, paseoDefaults } = JSON.parse(r.stdout)
    const run = runCalls()[0]!
    return { reported: { settings, paseoDefaults }, flags: run.slice(run.indexOf('--provider'), run.indexOf('--label')) }
  }

  test.each([
    ['PASEO_AGENT_ID', sourceSession()],
    ['the provider session id', { CLAUDE_CODE_SESSION_ID: SOURCE_SESSION }],
  ])('the successor gets the settings the source agent, found by %s, has at launch', (_, session) => {
    expect(launchWith(CONFIG, session)).toEqual({
      reported: { settings: { model: 'claude-opus-5-6', mode: 'auto', thinking: 'high' }, paseoDefaults: [] },
      flags: ['--provider', 'claude', '--model', 'claude-opus-5-6', '--mode', 'auto', '--thinking', 'high'],
    })
  })

  test('a setting missing from the record gets no flag and is reported as a Paseo default', () => {
    expect(launchWith({ model: 'claude-opus-5-6', modeId: 'auto' })).toEqual({
      reported: { settings: { model: 'claude-opus-5-6', mode: 'auto' }, paseoDefaults: ['thinking'] },
      flags: ['--provider', 'claude', '--model', 'claude-opus-5-6', '--mode', 'auto'],
    })
  })

  test('a successor on another provider gets none of the settings', () => {
    expect(launchWith(CONFIG, sourceSession(), ['--provider', 'codex'])).toEqual({ reported: NONE, flags: ['--provider', 'codex'] })
  })

  test('a session without a Paseo agent launches with no settings', () => {
    seed([titled(W1)], [])
    const outsider = { CLAUDE_CODE_SESSION_ID: OUTSIDER_SESSION }
    const { path } = createHandoff('next', outsider, ['--workspace', W1])
    writeBody(path)

    const r = exec(successor, ['launch', path], outsider)
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toMatchObject(NONE)
    expect(runCalls()[0]!.slice(5, 8)).toEqual(['--provider', 'claude', '--label'])
  })
})

describe('workspace targeting', () => {
  test('two workspaces on the same cwd: the source agent workspace wins and numbering stays inside it', () => {
    seed(
      [titled(W1), titled(W2)],
      [agent('agent-other', '🔴 test-task #7', W2), agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)],
    )
    const { path, name } = createHandoff('continue-test-task', sourceSession('agent-src', W1))
    expect(name).toBe('🔴 test-task #2')
    writeBody(path)

    expect(exec(successor, ['launch', path], sourceSession('agent-src', W1)).code).toBe(0)
    expect(runCalls().map((args) => args[2])).toEqual([W1])
    expect(state().agents.filter((a) => a.workspaceId === W2).map((a) => a.id)).toEqual(['agent-other'])
  })

  test('without a Paseo agent the workspace is never taken from cwd', () => {
    seed([titled(W1)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])
    const r = exec(successor, ['create', 'continue-test-task'], { CLAUDE_CODE_SESSION_ID: OUTSIDER_SESSION })

    expect(r.code).toBe(3)
    expect(r.stderr).toContain('never taken from cwd')
    expect(existsSync(join(home, '.agents'))).toBe(false)
  })

  test('a session mapped only through its provider id finds its agent workspace', () => {
    seed([titled(W1), titled(W2)], [agent('agent-src', '🔴 test-task', W2, SOURCE_SESSION)])
    const { name, path } = createHandoff('continue-test-task', { CLAUDE_CODE_SESSION_ID: SOURCE_SESSION })

    expect(name).toBe('🔴 test-task #2')
    expect(fmLines(path)).toContain(`workspace_id: "${W2}"`)
  })

  test('an explicit --workspace is used when the session is not a Paseo agent, and needs --task', () => {
    seed([titled(W1, null), titled(W2, 'Manual Title')], [])
    const outsider = { CLAUDE_CODE_SESSION_ID: OUTSIDER_SESSION }

    const noTask = exec(successor, ['create', 'next', '--workspace', W2], outsider)
    expect(noTask.code).toBe(3)
    expect(noTask.stderr).toContain('pass --task')

    const { name, path } = createHandoff('next', outsider, ['--workspace', W2, '--task', 'test-task'])
    expect(name).toBe('🔴 test-task #2')
    expect(fmLines(path).slice(3)).toEqual([`workspace_id: "${W2}"`, 'successor_name: "🔴 test-task #2"'])
  })

  test.each([
    ['PASEO_WORKSPACE_ID disagrees with the agent', { ...sourceSession('agent-src', W2) }, [], 'differs from agent'],
    ['--workspace disagrees with the agent', sourceSession(), ['--workspace', W2], 'differs from this agent'],
    ['PASEO_AGENT_ID is unknown', sourceSession('agent-missing'), [], 'is not a Paseo agent'],
    ['PASEO_AGENT_ID belongs to another provider session', { CLAUDE_CODE_SESSION_ID: OUTSIDER_SESSION, PASEO_AGENT_ID: 'agent-src' }, [], 'belongs to provider session'],
    ['the workspace is not active', { CLAUDE_CODE_SESSION_ID: OUTSIDER_SESSION }, ['--workspace', 'wks_gone', '--task', 'test-task'], 'is not an active Paseo workspace'],
  ])('refuses when %s', (_, session, args, message) => {
    seed([titled(W1), titled(W2)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])
    const r = exec(successor, ['create', 'next', ...args], session)

    expect(r.code).toBe(3)
    expect(r.stderr).toContain(message)
    expect(existsSync(join(home, '.agents'))).toBe(false)
  })
})

describe('workspace title', () => {
  test('an empty workspace title gets the task name before launch', () => {
    seed([titled(W1, null)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])
    const { path } = createHandoff('continue-test-task', sourceSession())
    expect(fmLines(path).slice(3)).toEqual([`workspace_id: "${W1}"`, 'successor_name: "🔴 test-task #2"', 'workspace_title: "test-task"'])
    writeBody(path)

    const r = exec(successor, ['launch', path], sourceSession())
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).workspaceTitle).toBe('test-task')
    const order = calls().map((args) => args.slice(0, 2).join(' '))
    expect(order.indexOf('workspace rename')).toBeLessThan(order.indexOf(`run --workspace`))
    expect(state().workspaces[0]!.title).toBe('test-task')
  })

  test('a manual title set after the handoff was written is preserved', () => {
    seed([titled(W1, null)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])
    const { path } = createHandoff('continue-test-task', sourceSession())
    writeBody(path)
    const s = state()
    s.workspaces[0]!.title = 'my-own-title'
    writeFileSync(join(paseoHome, 'fake-state.json'), JSON.stringify(s))
    writeFileSync(join(paseoHome, 'projects', 'workspaces.v2.json'), JSON.stringify(s.workspaces))

    expect(exec(successor, ['launch', path], sourceSession()).code).toBe(0)
    expect(calls().some((args) => args[0] === 'workspace' && args[1] === 'rename')).toBe(false)
    expect(state().workspaces[0]!.title).toBe('my-own-title')
  })

  test('the workspace title supplies the task name when the agent name is not a task name', () => {
    seed([titled(W1, '🟡 test-task')], [agent('agent-src', null, W1, SOURCE_SESSION)])
    const { name, path } = createHandoff('continue-test-task', sourceSession())

    expect(name).toBe('🔴 test-task #2')
    expect(fmLines(path).some((line) => line.startsWith('workspace_title'))).toBe(false)
  })
})

describe('duplicate and uncertain launches', () => {
  function prepared(extra: Record<string, unknown> = {}) {
    seed([titled(W1)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)], extra)
    const { path } = createHandoff('continue-test-task', sourceSession())
    writeBody(path)
    return path
  }

  test('a second launch is refused by the lock and starts nothing', () => {
    const path = prepared()
    expect(exec(successor, ['launch', path], sourceSession()).code).toBe(0)
    const lock = JSON.parse(readFileSync(`${path}.launch`, 'utf8'))
    expect([lock.state, lock.agentId, lock.workspaceId, lock.name]).toEqual(['launched', 'agent-1', W1, '🔴 test-task #2'])

    const again = exec(successor, ['launch', path], sourceSession())
    expect(again.code).toBe(3)
    expect(again.stderr).toContain('a launch of this handoff was already attempted')
    expect(runCalls().length).toBe(1)
  })

  test('an agent already labelled for the handoff blocks a launch even without the lock', () => {
    const path = prepared()
    expect(exec(successor, ['launch', path], sourceSession()).code).toBe(0)
    rmSync(`${path}.launch`)

    const again = exec(successor, ['launch', path], sourceSession())
    expect(again.code).toBe(3)
    expect(again.stderr).toContain('already exists for this handoff')
    expect(runCalls().length).toBe(1)
    expect(existsSync(`${path}.launch`)).toBe(false)
  })

  test('a continuation that appeared after create makes the number stale', () => {
    const path = prepared()
    const s = state()
    s.agents.push(agent('agent-race', '🔴 test-task #2', W1))
    writeFileSync(join(paseoHome, 'fake-state.json'), JSON.stringify(s))

    const r = exec(successor, ['launch', path], sourceSession())
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('already named')
    expect(runCalls()).toEqual([])
  })

  test('a later continuation number on another agent makes the handoff stale', () => {
    const path = prepared()
    const s = state()
    s.agents.push(agent('agent-race', '🟡 test-task #3', W1))
    writeFileSync(join(paseoHome, 'fake-state.json'), JSON.stringify(s))

    const r = exec(successor, ['launch', path], sourceSession())
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('expected #4, handoff says #2')
    expect(runCalls()).toEqual([])
    expect(existsSync(`${path}.launch`)).toBe(false)
  })

  test('a body that only mentions the placeholder is launched', () => {
    seed([titled(W1)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])
    const { path } = createHandoff('about-placeholders', sourceSession())
    writeFileSync(path, readFileSync(path, 'utf8').replace('<!-- handoff body -->', `${BODY}\nKeep the \`<!-- handoff body -->\` marker in templates.\n`))

    expect(exec(successor, ['launch', path], sourceSession()).code).toBe(0)
  })

  test('a picked-up, unwritten or foreign handoff is not launched', () => {
    seed([titled(W1)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])
    const unwritten = createHandoff('unwritten', sourceSession()).path
    expect(exec(successor, ['launch', unwritten], sourceSession()).stderr).toContain('placeholder')

    const picked = createHandoff('picked', sourceSession()).path
    writeBody(picked)
    expect(exec(pickup, [picked], { CLAUDE_CODE_SESSION_ID: OUTSIDER_SESSION }).code).toBe(0)
    expect(exec(successor, ['launch', picked], sourceSession()).stderr).toContain('already picked up')

    const foreign = createHandoff('foreign', sourceSession()).path
    writeBody(foreign)
    const r = exec(successor, ['launch', foreign], { CLAUDE_CODE_SESSION_ID: OUTSIDER_SESSION, PASEO_AGENT_ID: 'agent-src' })
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('not by this session')

    expect(runCalls()).toEqual([])
  })

  test('a legacy handoff without metadata is refused', () => {
    seed([titled(W1)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])
    const dir = join(home, '.agents', 'handoffs', 'synthetic')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'legacy.md')
    writeFileSync(path, `---\nstatus: open\ncreated_by: claude:${SOURCE_SESSION}\ncreated_at: 2026-12-01T00:00:00.000Z\n---\n\n${BODY}`)

    const r = exec(successor, ['launch', path], sourceSession())
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('no workspace_id or successor_name')
  })

  test('a failed run without proof keeps both locks until resolve --release, then one relaunch succeeds', () => {
    const path = prepared({ failRun: 'before-create' })
    const r = exec(successor, ['launch', path], sourceSession())

    expect(r.code).toBe(1)
    expect(r.stderr).toContain('successor state unknown: paseo run failed: fake paseo: provider unavailable')
    expect(r.stderr).toContain(`resolve ${path} --release`)
    expect(r.stderr).toContain('paseo ls -a -g --label handoff=')
    const lock = JSON.parse(readFileSync(`${path}.launch`, 'utf8'))
    expect(lock.state).toBe('uncertain')
    expect(existsSync(lock.guard)).toBe(true)

    const pending = exec(successor, ['resolve', path], sourceSession())
    expect(pending.code).toBe(3)
    expect(pending.stderr).toContain('--release')
    expect(existsSync(`${path}.launch`)).toBe(true)

    const released = exec(successor, ['resolve', path, '--release'], sourceSession())
    expect(released.code).toBe(0)
    expect(JSON.parse(released.stdout)).toEqual({ state: 'released' })
    expect(existsSync(`${path}.launch`)).toBe(false)
    expect(existsSync(lock.guard)).toBe(false)

    const s = state()
    delete (s as { failRun?: string }).failRun
    writeFileSync(join(paseoHome, 'fake-state.json'), JSON.stringify(s))
    expect(exec(successor, ['launch', path], sourceSession()).code).toBe(0)
    expect(state().agents.filter((a) => a.labels.handoff !== undefined).length).toBe(1)
  })

  test('a malformed success whose agent is not yet listed stays unknown, and resolve later records it', () => {
    const path = prepared({ failRun: 'malformed', hideRunAgentFromLs: 1 })
    const r = exec(successor, ['launch', path], sourceSession())

    expect(r.code).toBe(1)
    expect(r.stderr).toContain('successor state unknown: paseo run exited 0 without an agent id')
    expect(JSON.parse(readFileSync(`${path}.launch`, 'utf8')).state).toBe('uncertain')
    expect(exec(successor, ['launch', path], sourceSession()).code).toBe(3)

    const resolved = exec(successor, ['resolve', path], sourceSession())
    expect(resolved.code).toBe(0)
    expect(JSON.parse(resolved.stdout)).toEqual({ state: 'launched', agentId: 'agent-1' })
    const lock = JSON.parse(readFileSync(`${path}.launch`, 'utf8'))
    expect([lock.state, lock.agentId]).toEqual(['launched', 'agent-1'])
    expect(existsSync(lock.guard)).toBe(false)
    expect(runCalls().length).toBe(1)
  })

  test('a malformed success is recognised by its label when it is listed', () => {
    const path = prepared({ failRun: 'malformed' })
    const r = exec(successor, ['launch', path], sourceSession())

    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).agentId).toBe('agent-1')
  })

  test('a lock that cannot be written for another reason is reported, not taken for a held lock', () => {
    const path = prepared()
    const dir = join(path, '..')
    chmodSync(dir, 0o555)
    try {
      const r = exec(successor, ['launch', path], sourceSession())
      expect(r.code).toBe(1)
      expect(r.stderr).toMatch(/EACCES|EPERM/)
      expect(r.stderr).not.toContain('already attempted')
    } finally {
      chmodSync(dir, 0o755)
    }
    expect(runCalls()).toEqual([])
  })

  test('a run that fails after creating is recognised by its label', () => {
    const path = prepared({ failRun: 'after-create' })
    const r = exec(successor, ['launch', path], sourceSession())

    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).agentId).toBe('agent-1')
    expect(JSON.parse(readFileSync(`${path}.launch`, 'utf8')).state).toBe('launched')
  })

  test('an unknown outcome keeps the lock and reports uncertainty', () => {
    const path = prepared({ failRun: 'after-create', failLsAfterRun: true })
    const r = exec(successor, ['launch', path], sourceSession())

    expect(r.code).toBe(1)
    expect(r.stderr).toContain('successor state unknown')
    expect(JSON.parse(readFileSync(`${path}.launch`, 'utf8')).state).toBe('uncertain')

    const again = exec(successor, ['launch', path], sourceSession())
    expect(again.code).toBe(3)
    expect(runCalls().length).toBe(1)
  })
})

describe('concurrent launches', () => {
  async function launchTogether(paths: string[], sessions: Record<string, string>[]) {
    const procs = paths.map((path, i) =>
      Bun.spawn([process.execPath, successor, 'launch', path], { cwd, env: env(sessions[i]!), stdout: 'pipe', stderr: 'pipe' }),
    )
    return Promise.all(procs.map(async (proc) => ({ code: await proc.exited, stderr: await new Response(proc.stderr).text() })))
  }

  test('two distinct handoffs for the same successor start exactly one agent', async () => {
    seed([titled(W1)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION), agent('agent-two', '🔴 test-task #2', W1, SUCCESSOR_SESSION)], { runDelayMs: 1500 })
    const asTwo = { CLAUDE_CODE_SESSION_ID: SUCCESSOR_SESSION, PASEO_AGENT_ID: 'agent-two' }
    const a = createHandoff('from-source', sourceSession())
    const b = createHandoff('from-second', asTwo)
    expect([a.name, b.name]).toEqual(['🔴 test-task #3', '🔴 test-task #3'])
    writeBody(a.path)
    writeBody(b.path)

    const results = await launchTogether([a.path, b.path], [sourceSession(), asTwo])
    expect(results.map((r) => r.code).sort()).toEqual([0, 3])
    expect(results.find((r) => r.code === 3)!.stderr).toContain('another launch of "🔴 test-task #3"')
    expect(runCalls().length).toBe(1)
    expect(readdirSync(join(home, '.agents', 'handoffs', '.launch-guards'))).toEqual([])
  }, 20_000)

  test('the same handoff launched twice at once starts exactly one agent', async () => {
    seed([titled(W1)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)], { runDelayMs: 1500 })
    const { path } = createHandoff('continue-test-task', sourceSession())
    writeBody(path)

    const results = await launchTogether([path, path], [sourceSession(), sourceSession()])
    expect(results.map((r) => r.code).sort()).toEqual([0, 3])
    expect(runCalls().length).toBe(1)
  }, 20_000)

  test('after one launch finishes, a second handoff with the same name is refused by the agent list', () => {
    seed([titled(W1)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION), agent('agent-two', '🔴 test-task #2', W1, SUCCESSOR_SESSION)])
    const asTwo = { CLAUDE_CODE_SESSION_ID: SUCCESSOR_SESSION, PASEO_AGENT_ID: 'agent-two' }
    const a = createHandoff('from-source', sourceSession())
    const b = createHandoff('from-second', asTwo)
    writeBody(a.path)
    writeBody(b.path)

    expect(exec(successor, ['launch', a.path], sourceSession()).code).toBe(0)
    const second = exec(successor, ['launch', b.path], asTwo)
    expect(second.code).toBe(3)
    expect(second.stderr).toContain('already named "🔴 test-task #3"')
    expect(existsSync(`${b.path}.launch`)).toBe(false)
    expect(runCalls().length).toBe(1)
  })
})

describe('task name and ambiguity', () => {
  test('--task that differs from the agent task is refused, an equal one is accepted', () => {
    seed([titled(W1, 'other-title')], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])

    const differs = exec(successor, ['create', 'next', '--task', 'auth-rework'], sourceSession())
    expect(differs.code).toBe(3)
    expect(differs.stderr).toContain('--task auth-rework differs from this task\'s name test-task')
    expect(existsSync(join(home, '.agents'))).toBe(false)

    expect(createHandoff('next', sourceSession(), ['--task', 'test-task']).name).toBe('🔴 test-task #2')
  })

  test('the agent name wins over the workspace title', () => {
    seed([titled(W1, 'other-title')], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])
    expect(createHandoff('next', sourceSession()).name).toBe('🔴 test-task #2')
  })

  test.each([
    ['PASEO_AGENT_ID belongs to another provider session', { CLAUDE_CODE_SESSION_ID: OUTSIDER_SESSION, PASEO_AGENT_ID: 'agent-src' }],
    ['PASEO_WORKSPACE_ID disagrees with the agent', { ...sourceSession('agent-src', W2) }],
    ['PASEO_AGENT_ID is unknown', sourceSession('agent-missing')],
  ])('an explicit --workspace resolves the ambiguity when %s', (_, session) => {
    seed([titled(W1), titled(W2, 'other-task')], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])
    const refused = exec(successor, ['create', 'next'], session)
    expect(refused.code).toBe(3)
    expect(refused.stderr).toContain('pass --workspace')

    const { name, path } = createHandoff('next', session, ['--workspace', W2])
    expect(name).toBe('🔴 other-task #2')
    expect(fmLines(path)).toContain(`workspace_id: "${W2}"`)
  })

  test('two agent records for one session are ambiguous until --workspace is given', () => {
    seed([titled(W1), titled(W2)], [agent('agent-a', '🔴 test-task', W1, SOURCE_SESSION), agent('agent-b', '🔴 test-task', W2, SOURCE_SESSION)])
    const session = { CLAUDE_CODE_SESSION_ID: SOURCE_SESSION }
    const refused = exec(successor, ['create', 'next'], session)
    expect(refused.code).toBe(3)
    expect(refused.stderr).toContain('several Paseo agents hold session')

    expect(fmLines(createHandoff('next', session, ['--workspace', W2]).path)).toContain(`workspace_id: "${W2}"`)
  })

  test('a stale nativeHandle does not hide a current runtime session id', () => {
    seed([titled(W1)], [agent('agent-src', '🔴 test-task', W1)])
    const dir = join(paseoHome, 'agents', cwd.replaceAll('/', '-'))
    writeFileSync(
      join(dir, 'agent-src.json'),
      JSON.stringify({ id: 'agent-src', persistence: { nativeHandle: OUTSIDER_SESSION }, runtimeInfo: { sessionId: SOURCE_SESSION } }),
    )
    expect(createHandoff('next', sourceSession()).name).toBe('🔴 test-task #2')
  })
})

describe('paths with spaces', () => {
  test('the successor prompt quotes the path', () => {
    cwd = join(root, 'work', 'my repo')
    mkdirSync(cwd, { recursive: true })
    seed([titled(W1)], [agent('agent-src', '🔴 test-task', W1, SOURCE_SESSION)])
    const { path } = createHandoff('continue-test-task', sourceSession())
    writeBody(path)

    expect(exec(successor, ['launch', path], sourceSession()).code).toBe(0)
    expect(runCalls()[0]!.at(-1)).toBe(`/handoff-pickup ${JSON.stringify(path)}`)
  })
})
