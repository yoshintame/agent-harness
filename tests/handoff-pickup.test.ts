import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const script = resolve(import.meta.dir, '..', '.apm', 'skills', 'handoff-pickup', 'scripts', 'handoff-pickup.ts')
const CREATOR = '11111111-1111-4111-8111-111111111111'
const FIRST = '33333333-3333-4333-8333-333333333333'
const SECOND = '44444444-4444-4444-8444-444444444444'
const BODY = '\n# Init: continue test-task\n\nSynthetic body.\n'
const META_FM = [
  'status: open',
  `created_by: claude:${CREATOR}`,
  'created_at: 2026-12-01T10:00:00.000Z',
  'workspace_id: "wks_example"',
  'successor_name: "🔴 test-task #2"',
  'workspace_title: "test-task"',
]
const LEGACY_FM = ['status: open', `created_by: ${CREATOR}`, 'created_at: 2026-12-01T10:00:00.000Z']

let root: string
let dir: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'handoff-pickup-')))
  dir = join(root, 'home', '.agents', 'handoffs', '-work-repo')
  mkdirSync(dir, { recursive: true })
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

function write(name: string, fm: string[], body = BODY): string {
  const path = join(dir, name)
  writeFileSync(path, `---\n${fm.join('\n')}\n---\n${body}`)
  return path
}

function run(args: string[], session: Record<string, string> = {}) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: join(root, 'home'), ...session }
  const proc = Bun.spawnSync([process.execPath, script, ...args], { env, stdout: 'pipe', stderr: 'pipe' })
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

const asClaude = (id: string) => ({ CLAUDE_CODE_SESSION_ID: id })

function fmLines(path: string): string[] {
  return readFileSync(path, 'utf8').split('---\n')[1]!.trimEnd().split('\n')
}

describe('pickup', () => {
  test('stamps consumption and keeps the metadata fields in place', () => {
    const path = write('continue-test-task.md', META_FM)
    const r = run([path], asClaude(FIRST))

    expect(r.code).toBe(0)
    expect(r.stdout).toBe(BODY)
    expect(r.stderr).toBe('handoff-pickup: target workspace wks_example as 🔴 test-task #2\n')
    const lines = fmLines(path)
    expect(lines.slice(0, 6)).toEqual(['status: consumed', ...META_FM.slice(1)])
    expect(lines[6]).toBe(`consumed_by: [claude:${FIRST}]`)
    expect(lines[7]).toMatch(/^consumed_at: \[\d{4}-\d{2}-\d{2}T[^\]]+\]$/)
    expect(lines.length).toBe(8)
    expect(readFileSync(path, 'utf8').endsWith(`---\n${BODY}`)).toBe(true)
  })

  test('keeps unknown frontmatter keys after the known ones', () => {
    const path = write('extra.md', [...LEGACY_FM, 'effort: "high"'])
    expect(run([path], asClaude(FIRST)).code).toBe(0)

    const lines = fmLines(path)
    expect(lines.slice(0, 3)).toEqual(['status: consumed', ...LEGACY_FM.slice(1)])
    expect(lines.slice(3, 4)).toEqual([`consumed_by: [claude:${FIRST}]`])
    expect(lines[5]).toBe('effort: "high"')
  })

  test('a legacy handoff without metadata picks up as before', () => {
    const path = write('legacy-step.md', LEGACY_FM)
    const r = run([path], asClaude(FIRST))

    expect(r.code).toBe(0)
    expect(r.stdout).toBe(BODY)
    expect(r.stderr).toBe('')
    expect(fmLines(path).slice(0, 4)).toEqual(['status: consumed', ...LEGACY_FM.slice(1), `consumed_by: [claude:${FIRST}]`])
  })

  test('a second session is refused with exit 3 and leaves the file untouched until force', () => {
    const path = write('continue-test-task.md', META_FM)
    expect(run([path], asClaude(FIRST)).code).toBe(0)
    const afterFirst = readFileSync(path, 'utf8')

    const second = run([path], asClaude(SECOND))
    expect(second.code).toBe(3)
    expect(second.stdout).toContain('ALREADY PICKED UP')
    expect(second.stdout).toContain(`claude:${FIRST}`)
    expect(second.stdout).not.toContain('Synthetic body')
    expect(readFileSync(path, 'utf8')).toBe(afterFirst)

    const again = run([path], asClaude(FIRST))
    expect(again.code).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe(afterFirst)

    const forced = run([path, 'force'], asClaude(SECOND))
    expect(forced.code).toBe(0)
    expect(fmLines(path)).toContain(`consumed_by: [claude:${FIRST}, claude:${SECOND}]`)
    expect(fmLines(path)).toContain('successor_name: "🔴 test-task #2"')
  })

  test('the creator is refused with exit 2, legacy unqualified ids included', () => {
    const path = write('legacy-step.md', LEGACY_FM)
    const before = readFileSync(path, 'utf8')
    const r = run([path], asClaude(CREATOR))

    expect(r.code).toBe(2)
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  test('warns when the session runs outside the handoff workspace', () => {
    const path = write('continue-test-task.md', META_FM)
    const r = run([path], { ...asClaude(FIRST), PASEO_WORKSPACE_ID: 'wks_other' })

    expect(r.code).toBe(0)
    expect(r.stderr).toContain('warning: this session runs in workspace wks_other, not the handoff\'s wks_example')
  })

  test('a Codex session is recorded with its provider prefix', () => {
    const path = write('continue-test-task.md', META_FM)
    expect(run([path], { CODEX_THREAD_ID: SECOND }).code).toBe(0)
    expect(fmLines(path)).toContain(`consumed_by: [codex:${SECOND}]`)
  })
})

describe('naming', () => {
  test('reads names from frontmatter without stamping or a session id', () => {
    const path = write('continue-test-task.md', META_FM)
    const before = readFileSync(path, 'utf8')
    const r = run(['--naming', path])

    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({
      path,
      source: 'frontmatter',
      workspaceId: 'wks_example',
      successorName: '🔴 test-task #2',
      workspaceTitle: 'test-task',
    })
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  test.each([
    ['/handoff-pickup PATH', 'claude'],
    ['$handoff-pickup PATH', 'codex'],
    ['/dev-handoff-pickup PATH force', 'dev copy with force'],
    ['\n  $handoff-pickup "PATH"\nmore text', 'quoted after blank line'],
  ])('extracts the path from the init prompt %p (%s)', (template) => {
    const path = write('continue-test-task.md', META_FM)
    const r = run(['--naming', '--prompt', template.replace('PATH', path)])

    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).successorName).toBe('🔴 test-task #2')
  })

  test('a prompt that is not a pickup command fails', () => {
    const r = run(['--naming', '--prompt', 'please /handoff-pickup later'])
    expect(r.code).toBe(1)
    expect(r.stdout).toBe('')
  })

  test('legacy handoffs take the name from the file name, deterministically', () => {
    const path = write('Fix-Reviewer_workspace.md', LEGACY_FM)
    const first = run(['--naming', path])
    const second = run(['--naming', path])

    expect(first.code).toBe(0)
    expect(first.stdout).toBe(second.stdout)
    expect(JSON.parse(first.stdout)).toEqual({
      path,
      source: 'filename',
      workspaceId: null,
      successorName: '🔴 fix-reviewer-workspace',
      workspaceTitle: 'fix-reviewer-workspace',
    })
  })

  test('legacy file names keep at most five words and need at least two', () => {
    const long = write('one-two-three-four-five-six-seven.md', LEGACY_FM)
    expect(JSON.parse(run(['--naming', long]).stdout).successorName).toBe('🔴 one-two-three-four-five')

    const single = write('continue.md', LEGACY_FM)
    expect(JSON.parse(run(['--naming', single]).stdout)).toEqual({
      path: single,
      source: 'filename',
      workspaceId: null,
      successorName: null,
      workspaceTitle: null,
    })
  })

  test('invalid metadata fails naming instead of passing it on', () => {
    const path = write('bad.md', [...LEGACY_FM, 'successor_name: "🔴 impl/test-task"'])
    const r = run(['--naming', path])

    expect(r.code).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('successor_name must be')
  })
})
