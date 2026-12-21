import { createHash } from 'node:crypto'

import { sortBy } from 'es-toolkit'
import { match, P } from 'ts-pattern'
import { z } from 'zod'

import { DEFAULT_SERVICE_PATTERNS, type ProjectConfig, SOURCE_ORDER, type ServiceOverride } from './config'
import type { Candidate } from './sources'
import { isRecord, matchesGlob } from './util'

export const STATE_KEY = 'paseoRunGenerator'
const STATE_VERSION = 1

export enum ScriptChangeKind {
  Added = 'added',
  Updated = 'updated',
  Unchanged = 'unchanged',
  Removed = 'removed',
  KeptEdited = 'kept-edited',
  KeptDeleted = 'kept-deleted',
  KeptSourceFailed = 'kept-source-failed',
}

export enum SetupChangeKind {
  Added = 'added',
  Updated = 'updated',
  Removed = 'removed',
  KeptDeleted = 'kept-deleted',
}

export interface ScriptChange {
  target: 'script'
  kind: ScriptChangeKind
  key: string
  script: string
}

export interface SetupChange {
  target: 'setup'
  kind: SetupChangeKind
}

export type Change = ScriptChange | SetupChange

export type ScriptEntry = { type: 'service'; command: string } | { command: string }

const RecordSchema = z.object({ script: z.string().min(1), hash: z.string().min(1) })

const SetupStateSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({ kind: z.literal('managed'), command: z.string().min(1) }),
  z.object({ kind: z.literal('detached') }),
])

const StateSchema = z.object({
  version: z.literal(STATE_VERSION),
  scripts: z.record(z.string(), RecordSchema).default({}),
  detached: z.array(z.string()).default([]),
  setup: SetupStateSchema.default({ kind: 'none' }),
})

type State = z.infer<typeof StateSchema>
type ScriptRecord = z.infer<typeof RecordSchema>
type SetupState = z.infer<typeof SetupStateSchema>

const EMPTY_STATE: State = { version: STATE_VERSION, scripts: {}, detached: [], setup: { kind: 'none' } }

type PlanProject = Pick<ProjectConfig, 'include' | 'exclude' | 'services' | 'servicePatterns' | 'portEnv'>

export interface PlanInput {
  existing: Record<string, unknown> | null
  candidates: Candidate[]
  failedSources: Candidate['source'][]
  project: PlanProject
  setupCommand: string | null
}

export interface Plan {
  config: Record<string, unknown>
  changes: Change[]
  warnings: string[]
}

export function keyOf(candidate: Pick<Candidate, 'source' | 'name'>): string {
  return `${candidate.source}:${candidate.name}`
}

export function planConfig({ existing, candidates, failedSources, project, setupCommand }: PlanInput): Plan {
  const base = existing ?? {}
  const scripts: Record<string, unknown> = { ...objectField({ config: base, field: 'scripts' }) }
  const state = stateOf(base[STATE_KEY])
  const selected = candidates
    .filter((candidate) => matchesAny({ patterns: project.include ?? ['*'], candidate }))
    .filter((candidate) => !matchesAny({ patterns: project.exclude, candidate }))
    .map((candidate) => ({ candidate, key: keyOf(candidate), entry: entryOf({ candidate, project }) }))
  const entryByKey = new Map(selected.map(({ key, entry }) => [key, entry]))
  const records: Record<string, ScriptRecord> = {}
  const detached = new Set(state.detached)
  const scriptChanges: ScriptChange[] = []

  for (const [key, record] of Object.entries(state.scripts)) {
    const current = scripts[record.script]
    const entry = entryByKey.get(key)
    const fate = fateOf({ current, record, sourceFailed: failedSources.some((source) => key.startsWith(`${source}:`)), entry })
    const change = (kind: ScriptChangeKind) => scriptChanges.push({ target: 'script', kind, key, script: record.script })
    match(fate)
      .with({ kind: RecordFate.Deleted }, () => {
        detached.add(key)
        change(ScriptChangeKind.KeptDeleted)
      })
      .with({ kind: RecordFate.Edited }, () => {
        detached.add(key)
        change(ScriptChangeKind.KeptEdited)
      })
      .with({ kind: RecordFate.SourceFailed }, () => {
        records[key] = record
        change(ScriptChangeKind.KeptSourceFailed)
      })
      .with({ kind: RecordFate.Stale }, () => {
        delete scripts[record.script]
        change(ScriptChangeKind.Removed)
      })
      .with({ kind: RecordFate.Refresh }, ({ entry }) => {
        scripts[record.script] = entry
        records[key] = { script: record.script, hash: hashOf(entry) }
        change(hashOf(current) === hashOf(entry) ? ScriptChangeKind.Unchanged : ScriptChangeKind.Updated)
      })
      .exhaustive()
  }

  const nameCounts = new Map<string, number>()
  for (const { candidate } of selected) nameCounts.set(candidate.name, (nameCounts.get(candidate.name) ?? 0) + 1)
  const fresh = sortBy(
    selected.filter(({ key }) => !detached.has(key)).filter(({ key }) => records[key] === undefined),
    [({ candidate }) => candidate.name, ({ candidate }) => SOURCE_ORDER.indexOf(candidate.source)],
  )
  for (const { candidate, key, entry } of fresh) {
    const preferred = (nameCounts.get(candidate.name) ?? 0) > 1 ? key : candidate.name
    const name = firstFreeName({ scripts, preferred, prefixed: key, service: isServiceEntry(entry) })
    scripts[name] = entry
    records[key] = { script: name, hash: hashOf(entry) }
    scriptChanges.push({ target: 'script', kind: ScriptChangeKind.Added, key, script: name })
  }

  const worktree = base.worktree === undefined ? undefined : objectField({ config: base, field: 'worktree' })
  const setup = planSetup({ worktree, state: state.setup, setupCommand })
  const config: Record<string, unknown> = { ...base, scripts }
  delete config[STATE_KEY]
  if (setup.worktree === undefined) delete config.worktree
  else config.worktree = setup.worktree
  config[STATE_KEY] = {
    version: STATE_VERSION,
    scripts: Object.fromEntries(sortBy(Object.entries(records), [([key]) => key])),
    detached: [...detached].sort(),
    setup: setup.state,
  } satisfies State

  const changes: Change[] = [...sortBy(scriptChanges, [({ script }) => script, ({ key }) => key]), ...(setup.change === null ? [] : [setup.change])]

  return { config, changes, warnings: serviceCollisionsOf(scripts) }
}

enum RecordFate {
  Deleted = 'deleted',
  Edited = 'edited',
  SourceFailed = 'source-failed',
  Stale = 'stale',
  Refresh = 'refresh',
}

type Fate = { kind: Exclude<RecordFate, RecordFate.Refresh> } | { kind: RecordFate.Refresh; entry: ScriptEntry }

interface FateOfInput {
  current: unknown
  record: ScriptRecord
  sourceFailed: boolean
  entry: ScriptEntry | undefined
}

function fateOf({ current, record, sourceFailed, entry }: FateOfInput): Fate {
  return match({ deleted: current === undefined, edited: hashOf(current) !== record.hash, sourceFailed, entry })
    .with({ deleted: true }, () => ({ kind: RecordFate.Deleted }) as const)
    .with({ edited: true }, () => ({ kind: RecordFate.Edited }) as const)
    .with({ sourceFailed: true }, () => ({ kind: RecordFate.SourceFailed }) as const)
    .with({ entry: P.nullish }, () => ({ kind: RecordFate.Stale }) as const)
    .with({ entry: P.nonNullable }, ({ entry }) => ({ kind: RecordFate.Refresh, entry }) as const)
    .exhaustive()
}

interface FirstFreeNameInput {
  scripts: Record<string, unknown>
  preferred: string
  prefixed: string
  service: boolean
}

function firstFreeName({ scripts, preferred, prefixed, service }: FirstFreeNameInput): string {
  const envNames = new Set(Object.entries(scripts).flatMap(([name, entry]) => (isServiceEntry(entry) ? [serviceEnvNameOf(name)] : [])))
  const isFree = (name: string) => (Object.hasOwn(scripts, name) ? false : service ? !envNames.has(serviceEnvNameOf(name)) : true)
  for (const name of [preferred, prefixed]) {
    if (isFree(name)) return name
  }
  for (let suffix = 2; ; suffix++) {
    const name = `${prefixed}-${suffix}`
    if (isFree(name)) return name
  }
}

interface PlanSetupInput {
  worktree: Record<string, unknown> | undefined
  state: SetupState
  setupCommand: string | null
}

interface SetupPlan {
  worktree: Record<string, unknown> | undefined
  state: SetupState
  change: SetupChange | null
}

function planSetup({ worktree, state, setupCommand }: PlanSetupInput): SetupPlan {
  const commands = normalizeCommands(worktree?.setup)
  const setupChange = (kind: SetupChangeKind): SetupChange => ({ target: 'setup', kind })

  return match(state)
    .with({ kind: 'detached' }, (detached) => ({ worktree, state: detached, change: null }))
    .with({ kind: 'none' }, (none) =>
      match(setupCommand)
        .with(P.nullish, () => ({ worktree, state: none, change: null }))
        .with(
          P.when((command) => commands.includes(command)),
          () => ({ worktree, state: none, change: null }),
        )
        .with(P.string, (command) => ({
          worktree: withSetup({ worktree, commands: [...commands, command] }),
          state: { kind: 'managed', command } as const,
          change: setupChange(SetupChangeKind.Added),
        }))
        .exhaustive(),
    )
    .with({ kind: 'managed' }, (managed) => {
      const index = commands.indexOf(managed.command)
      return match({ index, setupCommand })
        .with({ index: -1 }, () => ({ worktree, state: { kind: 'detached' } as const, change: setupChange(SetupChangeKind.KeptDeleted) }))
        .with({ setupCommand: P.nullish }, () => ({
          worktree: withSetup({ worktree, commands: commands.filter((_, position) => position !== index) }),
          state: { kind: 'none' } as const,
          change: setupChange(SetupChangeKind.Removed),
        }))
        .with({ setupCommand: managed.command }, () => ({ worktree, state: managed, change: null }))
        .with({ setupCommand: P.string }, ({ setupCommand: command }) => ({
          worktree: withSetup({ worktree, commands: commands.map((existing, position) => (position === index ? command : existing)) }),
          state: { kind: 'managed', command } as const,
          change: setupChange(SetupChangeKind.Updated),
        }))
        .exhaustive()
    })
    .exhaustive()
}

interface WithSetupInput {
  worktree: Record<string, unknown> | undefined
  commands: string[]
}

function withSetup({ worktree, commands }: WithSetupInput): Record<string, unknown> | undefined {
  const next: Record<string, unknown> = { ...worktree }
  if (commands.length === 0) delete next.setup
  else next.setup = commands
  return Object.keys(next).length === 0 ? undefined : next
}

function normalizeCommands(value: unknown): string[] {
  if (typeof value === 'string') return value.trim().length > 0 ? [value] : []
  if (!Array.isArray(value)) return []
  return value.filter((command): command is string => typeof command === 'string')
}

interface ObjectFieldInput {
  config: Record<string, unknown>
  field: string
}

function objectField({ config, field }: ObjectFieldInput): Record<string, unknown> {
  const value = config[field]
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error(`paseo.json field "${field}" must be an object`)
  return value
}

function stateOf(value: unknown): State {
  const parsed = StateSchema.safeParse(value)
  return parsed.success ? parsed.data : EMPTY_STATE
}

interface CandidateProjectInput {
  candidate: Candidate
  project: PlanProject
}

export function entryOf({ candidate, project }: CandidateProjectInput): ScriptEntry {
  const override = serviceOverrideOf({ candidate, services: project.services })
  const service = override === undefined ? matchesAny({ patterns: project.servicePatterns ?? DEFAULT_SERVICE_PATTERNS, candidate }) : override !== false
  if (!service) return { command: candidate.command }
  const portEnv = typeof override === 'object' ? (override.portEnv ?? project.portEnv) : project.portEnv
  const command = portEnv.length === 0 ? candidate.command : `env ${portEnv.map((name) => `${name}="$PASEO_PORT"`).join(' ')} ${candidate.command}`
  return { type: 'service', command }
}

interface ServiceOverrideOfInput {
  candidate: Candidate
  services: Record<string, ServiceOverride>
}

function serviceOverrideOf({ candidate, services }: ServiceOverrideOfInput): ServiceOverride | undefined {
  const exact = namesOf(candidate)
    .map((name) => services[name])
    .find((override) => override !== undefined)
  return exact ?? Object.entries(services).find(([pattern]) => matchesAny({ patterns: [pattern], candidate }))?.[1]
}

interface MatchesAnyInput {
  patterns: string[]
  candidate: Candidate
}

function matchesAny({ patterns, candidate }: MatchesAnyInput): boolean {
  return patterns.some((pattern) => namesOf(candidate).some((name) => matchesGlob({ pattern, name })))
}

function namesOf(candidate: Candidate): string[] {
  return [keyOf(candidate), candidate.name]
}

function isServiceEntry(entry: unknown): boolean {
  return isRecord(entry) ? entry.type === 'service' : false
}

export function serviceEnvNameOf(scriptName: string): string {
  return scriptName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

function serviceCollisionsOf(scripts: Record<string, unknown>): string[] {
  const namesByEnv = new Map<string, string[]>()
  for (const [name, entry] of Object.entries(scripts)) {
    if (!isServiceEntry(entry)) continue
    const envName = serviceEnvNameOf(name)
    namesByEnv.set(envName, [...(namesByEnv.get(envName) ?? []), name])
  }
  return [...namesByEnv]
    .filter(([, names]) => names.length > 1)
    .map(([envName, names]) => `services ${names.join(', ')} share the env name PASEO_SERVICE_${envName}_PORT; Paseo refuses to start services until one is renamed`)
}

export function hashOf(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex').slice(0, 16)
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}
