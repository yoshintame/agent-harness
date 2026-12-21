import { describe, expect, test } from 'bun:test'

import { SourceKind } from '../../src/config'
import { type Change, entryOf, hashOf, type PlanInput, planConfig, ScriptChangeKind, SetupChangeKind, STATE_KEY } from '../../src/plan'
import { matchesGlob } from '../../src/util'
import type { Candidate } from '../../src/sources'

const PROJECT: PlanInput['project'] = { exclude: [], services: {}, portEnv: ['PORT'] }

const pkg = (name: string): Candidate => ({ source: SourceKind.Package, name, command: `bun run ${name}` })
const mise = (name: string): Candidate => ({ source: SourceKind.Mise, name, command: `mise run ${name}` })
const scriptChange = (kind: ScriptChangeKind, key: string, script: string): Change => ({ target: 'script', kind, key, script })
const setupChange = (kind: SetupChangeKind): Change => ({ target: 'setup', kind })

function plan(input: Partial<PlanInput> & Pick<PlanInput, 'candidates'>) {
  return planConfig({ existing: null, failedSources: [], project: PROJECT, setupCommand: null, ...input })
}

function rerun(previous: Record<string, unknown>, input: Partial<PlanInput> & Pick<PlanInput, 'candidates'>) {
  return plan({ existing: structuredClone(previous), ...input })
}

describe('entries', () => {
  test('a dev script becomes a service that maps PASEO_PORT to PORT; a build script stays a plain script', () => {
    const { config } = plan({ candidates: [pkg('dev'), pkg('build')] })

    expect(config.scripts).toEqual({
      build: { command: 'bun run build' },
      dev: { type: 'service', command: 'env PORT="$PASEO_PORT" bun run dev' },
    })
  })

  test('per-repo port env mapping applies to one script by bare or source-qualified name', () => {
    const project = { ...PROJECT, portEnv: ['PORT'], services: { 'mise:web': { portEnv: ['VITE_PORT', 'APP_PORT'] }, docs: true, start: false } }

    expect(entryOf({ candidate: mise('web'), project })).toEqual({ type: 'service', command: 'env VITE_PORT="$PASEO_PORT" APP_PORT="$PASEO_PORT" mise run web' })
    expect(entryOf({ candidate: pkg('web'), project })).toEqual({ command: 'bun run web' })
    expect(entryOf({ candidate: pkg('docs'), project })).toEqual({ type: 'service', command: 'env PORT="$PASEO_PORT" bun run docs' })
    expect(entryOf({ candidate: pkg('start'), project })).toEqual({ command: 'bun run start' })
  })

  test('services keys accept globs on the bare or source-qualified name; exact keys win over globs', () => {
    const project = { ...PROJECT, services: { 'mise:*': { portEnv: ['VITE_PORT'] }, 'dev:*': false, 'mise:lint': false, 'worker*': true } }

    expect(entryOf({ candidate: mise('web'), project })).toEqual({ type: 'service', command: 'env VITE_PORT="$PASEO_PORT" mise run web' })
    expect(entryOf({ candidate: mise('lint'), project })).toEqual({ command: 'mise run lint' })
    expect(entryOf({ candidate: pkg('dev:web'), project })).toEqual({ command: 'bun run dev:web' })
    expect(entryOf({ candidate: pkg('dev'), project })).toEqual({ type: 'service', command: 'env PORT="$PASEO_PORT" bun run dev' })
    expect(entryOf({ candidate: pkg('worker-queue'), project })).toEqual({ type: 'service', command: 'env PORT="$PASEO_PORT" bun run worker-queue' })
  })

  test('the first matching glob key in config order decides', () => {
    const project = { ...PROJECT, services: { 'api*': { portEnv: ['FIRST'] }, '*api': { portEnv: ['SECOND'] } } }

    expect(entryOf({ candidate: pkg('api'), project })).toEqual({ type: 'service', command: 'env FIRST="$PASEO_PORT" bun run api' })
  })

  test('an empty port env list leaves the service command bare, PASEO_PORT only', () => {
    expect(entryOf({ candidate: pkg('dev'), project: { ...PROJECT, portEnv: [] } })).toEqual({ type: 'service', command: 'bun run dev' })
  })

  test('include and exclude filter by name or source-qualified name', () => {
    const { config } = plan({ candidates: [pkg('dev'), pkg('lint'), mise('lint'), mise('deploy')], project: { ...PROJECT, include: ['dev', 'mise:*'], exclude: ['*deploy'] } })

    expect(Object.keys(config.scripts as object)).toEqual(['dev', 'lint'])
    expect((config.scripts as Record<string, unknown>).lint).toEqual({ command: 'mise run lint' })
  })

  test('globs match the whole name only', () => {
    expect(matchesGlob({ pattern: 'dev:*', name: 'dev:web' })).toBe(true)
    expect(matchesGlob({ pattern: 'dev', name: 'devtools' })).toBe(false)
    expect(matchesGlob({ pattern: 'a.b', name: 'axb' })).toBe(false)
  })
})

describe('conflicts', () => {
  test('a name in both sources gets source-qualified names in both, independent of input order', () => {
    const forward = plan({ candidates: [pkg('dev'), mise('dev'), pkg('test')] })
    const backward = plan({ candidates: [pkg('test'), mise('dev'), pkg('dev')] })

    expect(Object.keys(forward.config.scripts as object).sort()).toEqual(['mise:dev', 'package:dev', 'test'])
    expect(backward.config).toEqual(forward.config)
  })

  test('a manual entry keeps its name and the generated one moves aside', () => {
    const existing = { scripts: { dev: { command: 'make dev' }, 'package:dev': { command: 'manual too' } } }
    const { config } = plan({ existing, candidates: [pkg('dev')] })

    expect(config.scripts).toEqual({
      dev: { command: 'make dev' },
      'package:dev': { command: 'manual too' },
      'package:dev-2': { type: 'service', command: 'env PORT="$PASEO_PORT" bun run dev' },
    })
  })

  test('a generated service never shares a Paseo service env name with an existing service', () => {
    const existing = { scripts: { 'web-dev': { type: 'service', command: 'manual' } } }
    const { config, warnings } = plan({ existing, candidates: [pkg('web:dev')], project: { ...PROJECT, services: { 'web:dev': true } } })

    expect(Object.keys(config.scripts as object)).toEqual(['web-dev', 'package:web:dev'])
    expect(warnings).toEqual([])
  })

  test('a plain script may share an env-normalized name with a service', () => {
    const existing = { scripts: { 'web-dev': { type: 'service', command: 'manual' } } }
    const { config } = plan({ existing, candidates: [pkg('web:dev')], project: { ...PROJECT, services: { 'web:dev': false } } })

    expect(Object.keys(config.scripts as object)).toEqual(['web-dev', 'web:dev'])
  })

  test('manual services that already collide are reported, not rewritten', () => {
    const existing = { scripts: { 'a-b': { type: 'service', command: 'x' }, a_b: { type: 'service', command: 'y' } } }
    const { config, warnings } = plan({ existing, candidates: [] })

    expect(config.scripts).toEqual(existing.scripts)
    expect(warnings).toEqual(['services a-b, a_b share the env name PASEO_SERVICE_A_B_PORT; Paseo refuses to start services until one is renamed'])
  })
})

describe('repeat runs', () => {
  test('a second run with the same inputs changes nothing', () => {
    const first = plan({ candidates: [pkg('dev'), mise('lint')], setupCommand: 'gen provision' })
    const second = rerun(first.config, { candidates: [pkg('dev'), mise('lint')], setupCommand: 'gen provision' })

    expect(second.config).toEqual(first.config)
    expect(second.changes.map(({ kind }) => kind)).toEqual([ScriptChangeKind.Unchanged, ScriptChangeKind.Unchanged])
  })

  test('manual entries and unknown top-level keys survive regeneration in place', () => {
    const existing = { metadataGeneration: { title: { instructions: 'x' } }, scripts: { manual: { command: 'echo hi' } }, worktree: { teardown: 'echo bye' } }
    const first = plan({ existing, candidates: [pkg('dev')] })
    const second = rerun(first.config, { candidates: [] })

    expect(second.config).toEqual({ ...existing, scripts: { manual: { command: 'echo hi' } }, [STATE_KEY]: second.config[STATE_KEY] })
    expect(Object.keys(first.config)).toEqual(['metadataGeneration', 'scripts', 'worktree', STATE_KEY])
  })

  test('a generated entry follows its source and is removed when the source drops it', () => {
    const first = plan({ candidates: [pkg('dev'), pkg('lint')] })
    const second = rerun(first.config, { candidates: [pkg('dev')], project: { ...PROJECT, portEnv: ['APP_PORT'] } })

    expect(second.config.scripts).toEqual({ dev: { type: 'service', command: 'env APP_PORT="$PASEO_PORT" bun run dev' } })
    expect(second.changes).toEqual([
      scriptChange(ScriptChangeKind.Updated, 'package:dev', 'dev'),
      scriptChange(ScriptChangeKind.Removed, 'package:lint', 'lint'),
    ])
  })

  test('a hand-edited generated entry is kept as is and no longer generated', () => {
    const first = plan({ candidates: [pkg('dev')] })
    const edited = structuredClone(first.config) as { scripts: Record<string, unknown> }
    edited.scripts.dev = { type: 'service', command: 'bun run dev --host' }
    const second = rerun(edited, { candidates: [pkg('dev')] })
    const third = rerun(second.config, { candidates: [pkg('dev')] })

    expect(second.config.scripts).toEqual({ dev: { type: 'service', command: 'bun run dev --host' } })
    expect(second.changes).toEqual([scriptChange(ScriptChangeKind.KeptEdited, 'package:dev', 'dev')])
    expect(third.config).toEqual(second.config)
  })

  test('a generated entry deleted by hand stays deleted', () => {
    const first = plan({ candidates: [pkg('dev'), pkg('lint')] })
    const pruned = structuredClone(first.config) as { scripts: Record<string, unknown> }
    delete pruned.scripts.lint
    const second = rerun(pruned, { candidates: [pkg('dev'), pkg('lint')] })

    expect(Object.keys(second.config.scripts as object)).toEqual(['dev'])
    expect((second.config[STATE_KEY] as { detached: string[] }).detached).toEqual(['package:lint'])
    expect(second.changes).toEqual([
      scriptChange(ScriptChangeKind.Unchanged, 'package:dev', 'dev'),
      scriptChange(ScriptChangeKind.KeptDeleted, 'package:lint', 'lint'),
    ])
  })

  test('entries of a source that failed to read are kept, not removed', () => {
    const first = plan({ candidates: [pkg('dev'), mise('lint')] })
    const second = rerun(first.config, { candidates: [pkg('dev')], failedSources: [SourceKind.Mise] })

    expect(second.config.scripts).toEqual(first.config.scripts)
    expect(second.changes).toContainEqual(scriptChange(ScriptChangeKind.KeptSourceFailed, 'mise:lint', 'lint'))
  })

  test('a kept entry is still generated once its source reads again', () => {
    const first = plan({ candidates: [pkg('dev'), mise('lint')] })
    const failed = rerun(first.config, { candidates: [pkg('dev')], failedSources: [SourceKind.Mise] })
    const recovered = rerun(failed.config, { candidates: [pkg('dev'), mise('lint')] })

    expect(recovered.config).toEqual(first.config)
    expect(recovered.changes).toEqual([scriptChange(ScriptChangeKind.Unchanged, 'package:dev', 'dev'), scriptChange(ScriptChangeKind.Unchanged, 'mise:lint', 'lint')])
  })

  test('a hand edit is detected even while its source fails to read', () => {
    const first = plan({ candidates: [mise('lint')] })
    const edited = structuredClone(first.config) as { scripts: Record<string, unknown> }
    edited.scripts.lint = { command: 'mise run lint --fix' }
    const second = rerun(edited, { candidates: [], failedSources: [SourceKind.Mise] })

    expect(second.changes).toEqual([scriptChange(ScriptChangeKind.KeptEdited, 'mise:lint', 'lint')])
    expect((second.config[STATE_KEY] as { detached: string[] }).detached).toEqual(['mise:lint'])
  })

  test('new entries are appended by name, then source, and changes are listed by script name', () => {
    const first = plan({ candidates: [pkg('zeta')] })
    const second = rerun(first.config, { candidates: [pkg('zeta'), pkg('beta'), mise('alpha')] })

    expect(Object.keys(second.config.scripts as object)).toEqual(['zeta', 'alpha', 'beta'])
    expect(second.changes).toEqual([
      scriptChange(ScriptChangeKind.Added, 'mise:alpha', 'alpha'),
      scriptChange(ScriptChangeKind.Added, 'package:beta', 'beta'),
      scriptChange(ScriptChangeKind.Unchanged, 'package:zeta', 'zeta'),
    ])
  })

  test('a generated name stays stable when a conflicting task appears later', () => {
    const first = plan({ candidates: [pkg('dev')] })
    const second = rerun(first.config, { candidates: [pkg('dev'), mise('dev')] })

    expect(Object.keys(second.config.scripts as object)).toEqual(['dev', 'mise:dev'])
    expect((second.config.scripts as Record<string, { command: string }>).dev?.command).toBe('env PORT="$PASEO_PORT" bun run dev')
  })

  test('a broken state block makes every entry manual instead of failing', () => {
    const first = plan({ candidates: [pkg('dev')] })
    const second = rerun({ ...first.config, [STATE_KEY]: { version: 99 } }, { candidates: [pkg('dev')] })

    expect(Object.keys(second.config.scripts as object)).toEqual(['dev', 'package:dev'])
  })

  test('the recorded hash is the hash of the written entry', () => {
    const first = plan({ candidates: [pkg('dev')] })
    const state = first.config[STATE_KEY] as { scripts: Record<string, { hash: string }> }

    expect(state.scripts['package:dev']?.hash).toBe(hashOf({ command: 'env PORT="$PASEO_PORT" bun run dev', type: 'service' }))
  })

  test('a non-object scripts field is refused', () => {
    expect(() => plan({ existing: { scripts: [] }, candidates: [] })).toThrow('paseo.json field "scripts" must be an object')
  })
})

describe('worktree setup', () => {
  test('the provision step is appended after manual setup commands and kept as a string list', () => {
    const { config, changes } = plan({ existing: { worktree: { setup: 'bun install' } }, candidates: [], setupCommand: 'gen provision' })

    expect(config.worktree).toEqual({ setup: ['bun install', 'gen provision'] })
    expect(changes).toEqual([setupChange(SetupChangeKind.Added)])
  })

  test('a changed provision command replaces the old one in place', () => {
    const first = plan({ existing: { worktree: { setup: ['a'] } }, candidates: [], setupCommand: 'old' })
    const moved = structuredClone(first.config) as { worktree: { setup: string[] } }
    moved.worktree.setup.push('b')
    const second = rerun(moved, { candidates: [], setupCommand: 'new' })

    expect(second.config.worktree).toEqual({ setup: ['a', 'new', 'b'] })
  })

  test('a provision step removed by hand is not added back', () => {
    const first = plan({ candidates: [], setupCommand: 'gen provision' })
    const second = rerun({ ...first.config, worktree: { setup: ['bun install'] } }, { candidates: [], setupCommand: 'gen provision' })
    const third = rerun(second.config, { candidates: [], setupCommand: 'gen provision' })

    const fourth = rerun(third.config, { candidates: [], setupCommand: 'gen provision' })

    expect(second.config.worktree).toEqual({ setup: ['bun install'] })
    expect(third.config.worktree).toEqual({ setup: ['bun install'] })
    expect(fourth.config.worktree).toEqual({ setup: ['bun install'] })
    expect(second.changes).toEqual([setupChange(SetupChangeKind.KeptDeleted)])
    expect(fourth.changes).toEqual([])
  })

  test('turning setup off removes only the generated step and an emptied worktree block', () => {
    const first = plan({ candidates: [], setupCommand: 'gen provision' })
    const second = rerun(first.config, { candidates: [], setupCommand: null })

    expect(first.config.worktree).toEqual({ setup: ['gen provision'] })
    expect(second.config.worktree).toBeUndefined()
    expect(second.changes).toEqual([setupChange(SetupChangeKind.Removed)])
  })

  test('a manual setup command equal to the provision step is not adopted', () => {
    const first = plan({ existing: { worktree: { setup: ['gen provision'] } }, candidates: [], setupCommand: 'gen provision' })
    const second = rerun(first.config, { candidates: [], setupCommand: null })

    expect(second.config.worktree).toEqual({ setup: ['gen provision'] })
  })
})
