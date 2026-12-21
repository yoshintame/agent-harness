import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const script = resolve(import.meta.dir, '..', '.apm', 'skills', 'handoff-create', 'scripts', 'handoff-create.ts')
const CLAUDE_SESSION = '11111111-1111-4111-8111-111111111111'
const CODEX_THREAD = '22222222-2222-4222-8222-222222222222'

let root: string
let home: string
let cwd: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'handoff-create-')))
  home = join(root, 'home')
  cwd = join(root, 'work', 'repo')
  mkdirSync(home, { recursive: true })
  mkdirSync(cwd, { recursive: true })
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

function run(args: string[], session: Record<string, string> = { CLAUDE_CODE_SESSION_ID: CLAUDE_SESSION }) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: home, ...session }
  const proc = Bun.spawnSync([process.execPath, script, ...args], { cwd, env, stdout: 'pipe', stderr: 'pipe' })
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

function handoffPath(slug: string): string {
  return join(home, '.agents', 'handoffs', cwd.replaceAll('/', '-'), `${slug}.md`)
}

function frontmatterLines(path: string): string[] {
  return readFileSync(path, 'utf8').split('---\n')[1]!.trimEnd().split('\n')
}

test('without metadata flags writes the legacy frontmatter and a Claude pickup command', () => {
  const r = run(['next-step'])
  const path = handoffPath('next-step')

  expect(r.code).toBe(0)
  expect(r.stdout).toBe(`${path}\n/handoff-pickup ${path}\n`)
  const lines = frontmatterLines(path)
  expect(lines.length).toBe(3)
  expect(lines[0]).toBe('status: open')
  expect(lines[1]).toBe(`created_by: claude:${CLAUDE_SESSION}`)
  expect(lines[2]).toMatch(/^created_at: \d{4}-\d{2}-\d{2}T/)
  expect(readFileSync(path, 'utf8').endsWith('---\n\n<!-- handoff body -->\n')).toBe(true)
})

test('a Codex session gets a $handoff-pickup command', () => {
  const r = run(['next-step'], { CODEX_THREAD_ID: CODEX_THREAD })

  expect(r.code).toBe(0)
  expect(r.stdout.split('\n')[1]).toBe(`$handoff-pickup ${handoffPath('next-step')}`)
  expect(frontmatterLines(handoffPath('next-step'))[1]).toBe(`created_by: codex:${CODEX_THREAD}`)
})

test('metadata flags become top-level JSON-quoted strings after created_at', () => {
  const r = run(['next-step', '--workspace-id', 'wks_example', '--successor-name', '🔴 test-task #2', '--workspace-title=test-task'])

  expect(r.code).toBe(0)
  expect(frontmatterLines(handoffPath('next-step')).slice(3)).toEqual([
    'workspace_id: "wks_example"',
    'successor_name: "🔴 test-task #2"',
    'workspace_title: "test-task"',
  ])
})

test('a subset of metadata flags writes only those keys', () => {
  const r = run(['next-step', '--successor-name', '🔴 test-task #3'])

  expect(r.code).toBe(0)
  expect(frontmatterLines(handoffPath('next-step')).slice(3)).toEqual(['successor_name: "🔴 test-task #3"'])
})

test.each([
  [['--workspace-id', '/tmp/repo']],
  [['--successor-name', '🔴 impl/test-task']],
  [['--successor-name', 'test-task #2']],
  [['--successor-name', '🔴 test-task #1']],
  [['--successor-name', '🔴 task #2']],
  [['--workspace-title', 'Test Task']],
  [['--workspace-title', 'one-two-three-four-five-six']],
])('rejects invalid metadata %p and writes nothing', (flags) => {
  const r = run(['next-step', ...flags])

  expect(r.code).toBe(1)
  expect(r.stderr).toContain('handoff-create: ')
  expect(existsSync(handoffPath('next-step'))).toBe(false)
})

test('refuses an existing handoff, a missing session and unknown flags', () => {
  expect(run(['next-step']).code).toBe(0)
  const again = run(['next-step'])
  expect(again.code).toBe(1)
  expect(again.stderr).toContain('already exists')

  const noSession = run(['other-step'], {})
  expect(noSession.code).toBe(1)
  expect(noSession.stderr).toBe('handoff-create: no session id found\n')
  expect(existsSync(handoffPath('other-step'))).toBe(false)

  const both = run(['other-step'], { CLAUDE_CODE_SESSION_ID: CLAUDE_SESSION, CODEX_THREAD_ID: CODEX_THREAD })
  expect(both.stderr).toBe('handoff-create: multiple session ids found\n')

  const unknown = run(['other-step', '--workspace', 'wks_example'])
  expect(unknown.code).toBe(1)
  expect(unknown.stderr).toContain('unknown flag')
})

test('every handoff skill bundles the same handoff-meta.ts', () => {
  const copies = ['handoff-create', 'handoff-pickup', 'handoff-continue'].map((skill) =>
    readFileSync(resolve(import.meta.dir, '..', '.apm', 'skills', skill, 'scripts', 'handoff-meta.ts'), 'utf8'),
  )
  expect(copies[1]).toBe(copies[0]!)
  expect(copies[2]).toBe(copies[0]!)
})
