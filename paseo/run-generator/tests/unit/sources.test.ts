import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { PackageManager, SourceKind } from '../../src/config'
import { detectPackageManager, readMiseTasks, readPackageScripts } from '../../src/sources'
import { shellWord } from '../../src/util'
import { createSandbox, installFakeMise, MISE_TOML, PACKAGE_JSON, type Sandbox, writeFiles } from '../fixtures'

let sandbox: Sandbox | undefined

afterEach(() => {
  sandbox?.cleanup()
  sandbox = undefined
})

function project(files: Record<string, string>): { sandbox: Sandbox; dir: string } {
  sandbox = createSandbox()
  const dir = join(sandbox.root, 'work', 'app')
  mkdirSync(dir, { recursive: true })
  writeFiles({ dir, files })
  return { sandbox, dir }
}

describe('package.json scripts', () => {
  test('lists runnable scripts with the lockfile package manager and skips lifecycle hooks', () => {
    const { dir } = project({ 'package.json': PACKAGE_JSON, 'bun.lock': '' })

    expect(readPackageScripts({ root: dir })).toEqual({
      ok: true,
      candidates: [
        { source: SourceKind.Package, name: 'dev', command: 'bun run dev' },
        { source: SourceKind.Package, name: 'build', command: 'bun run build' },
        { source: SourceKind.Package, name: 'test', command: 'bun run test' },
      ],
    })
  })

  test('a pre-prefixed script without a base script stays runnable', () => {
    const { dir } = project({ 'package.json': JSON.stringify({ scripts: { preview: 'vite preview', postgres: 'docker compose up db' } }) })

    expect(readPackageScripts({ root: dir })).toEqual({
      ok: true,
      candidates: [
        { source: SourceKind.Package, name: 'preview', command: 'npm run preview' },
        { source: SourceKind.Package, name: 'postgres', command: 'npm run postgres' },
      ],
    })
  })

  test('packageManager field wins over lockfiles, explicit config wins over both', () => {
    const { dir } = project({ 'package.json': JSON.stringify({ packageManager: 'pnpm@9.1.0', scripts: { dev: 'x' } }), 'yarn.lock': '' })

    expect(detectPackageManager({ root: dir, declared: 'pnpm@9.1.0' })).toBe(PackageManager.Pnpm)
    expect(detectPackageManager({ root: dir, declared: undefined })).toBe(PackageManager.Yarn)
    expect(readPackageScripts({ root: dir, packageManager: PackageManager.Bun })).toEqual({ ok: true, candidates: [{ source: SourceKind.Package, name: 'dev', command: 'bun run dev' }] })
  })

  test('no package.json is an empty source, broken JSON is a failed source', () => {
    const { dir } = project({ 'README.md': 'x' })
    expect(readPackageScripts({ root: dir })).toEqual({ ok: true, candidates: [] })
    writeFiles({ dir, files: { 'package.json': '{' } })
    const broken = readPackageScripts({ root: dir })
    expect(broken.ok).toBe(false)
  })

  test('script names with shell metacharacters are quoted', () => {
    expect(shellWord("it's dev")).toBe(`'it'"'"'s dev'`)
    expect(shellWord('dev:web')).toBe('dev:web')
  })
})

describe('mise tasks', () => {
  test('lists visible project tasks from real mise and skips hidden ones', () => {
    const { sandbox, dir } = project({ 'mise.toml': MISE_TOML })

    expect(readMiseTasks({ root: dir, env: sandbox.env })).toEqual({
      ok: true,
      candidates: [
        { source: SourceKind.Mise, name: 'dev', command: 'mise run dev' },
        { source: SourceKind.Mise, name: 'lint', command: 'mise run lint' },
      ],
    })
  })

  test('tasks from global or outside config files are not project tasks', () => {
    const { sandbox, dir } = project({ 'mise.toml': '[tasks.local]\nrun = "echo local"\n' })
    writeFiles({ dir: sandbox.home, files: { '.config/mise/config.toml': '[tasks.everywhere]\nrun = "echo global"\n' } })

    expect(readMiseTasks({ root: dir, env: sandbox.env })).toEqual({ ok: true, candidates: [{ source: SourceKind.Mise, name: 'local', command: 'mise run local' }] })
  })

  test('hidden, global and outside-root tasks in mise output are dropped by the generator itself', () => {
    const { sandbox, dir } = project({ 'mise.toml': '' })
    const tasks = [
      { name: 'kept', source: join(dir, 'mise.toml'), hide: false, global: false },
      { name: 'hidden', source: join(dir, 'mise.toml'), hide: true, global: false },
      { name: 'global', source: join(dir, 'mise.toml'), hide: false, global: true },
      { name: 'outside', source: join(sandbox.root, 'mise.toml'), hide: false, global: false },
      { name: 'nosource', hide: false, global: false },
    ]
    installFakeMise({ sandbox, script: `cat <<'JSON'\n${JSON.stringify(tasks)}\nJSON` })

    expect(readMiseTasks({ root: dir, env: sandbox.env, mise: join(sandbox.bin, 'mise') })).toEqual({ ok: true, candidates: [{ source: SourceKind.Mise, name: 'kept', command: 'mise run kept' }] })
  })

  test('mise failing is a failed source with its stderr', () => {
    const { sandbox, dir } = project({})
    installFakeMise({ sandbox, script: 'echo "config not trusted" >&2; exit 1' })

    expect(readMiseTasks({ root: dir, env: sandbox.env, mise: join(sandbox.bin, 'mise') })).toEqual({ ok: false, error: 'mise tasks ls exited with 1: config not trusted' })
  })

  test('mise missing from PATH is an empty source', () => {
    const { sandbox, dir } = project({})

    expect(readMiseTasks({ root: dir, env: sandbox.env, mise: join(sandbox.bin, 'no-such-mise') })).toEqual({ ok: true, candidates: [] })
  })
})
