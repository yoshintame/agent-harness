import { createHash } from 'node:crypto'

import { sortBy } from 'es-toolkit'
import { z } from 'zod'

import { DEFAULT_SERVICE_PATTERNS, type ProjectConfig, SOURCE_ORDER, SourceKind } from './config'
import type { Candidate } from './sources'

export const STATE_KEY = 'paseoRunGenerator'
const STATE_VERSION = 1

export enum ChangeKind {
  Added = 'added',
  Updated = 'updated',
  Unchanged = 'unchanged',
  Removed = 'removed',
  KeptEdited = 'kept-edited',
  KeptDeleted = 'kept-deleted',
  KeptSourceFailed = 'kept-source-failed',
  SetupAdded = 'setup-added',
  SetupUpdated = 'setup-updated',
  SetupRemoved = 'setup-removed',
  SetupKeptDeleted = 'setup-kept-deleted',
}

export interface Change {
  kind: ChangeKind
  key?: string
  script?: string
}

export type ScriptEntry = { type: 'service'; command: string } | { command: string }

const RecordSchema = z.object({ script: z.string().min(1), hash: z.string().min(1) })

const StateSchema = z.object({
  version: z.literal(STATE_VERSION),
  scripts: z.record(z.string(), RecordSchema).default({}),
  detached: z.array(z.string()).default([]),
  setup: z.string().nullable().default(null),
  setupDetached: z.boolean().default(false),
})

type State = z.infer<typeof StateSchema>
type ScriptRecord = z.infer<typeof RecordSchema>

const EMPTY_STATE: State = { version: STATE_VERSION, scripts: {}, detached: [], setup: null, setupDetached: false }

export interface PlanInput {
  existing: Record<string, unknown> | null
  candidates: Candidate[]
  failedSources: SourceKind[]
  project: Pick<ProjectConfig, 'include' | 'exclude' | 'services' | 'servicePatterns' | 'portEnv'>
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
  const existingScripts = objectField({ config: base, field: 'scripts' })
  const state = stateOf(base[STATE_KEY])
  const changes: Change[] = []
  const scripts: Record<string, unknown> = { ...existingScripts }
  const records: Record<string, ScriptRecord> = {}
  const detached = new Set(state.detached)
  const failed = new Set(failedSources)
  const selected = candidates.filter((candidate) => isSelected({ candidate, project }))
  const selectedByKey = new Map(selected.map((candidate) => [keyOf(candidate), candidate]))
  const assigned = new Map<string, string>()

  for (const key of Object.keys(state.scripts).sort()) {
    const record = state.scripts[key]
    if (record === undefined) continue
    const current = existingScripts[record.script]
    const source = sourceOfKey(key)
    if (current === undefined) {
      detached.add(key)
      changes.push({ kind: ChangeKind.KeptDeleted, key, script: record.script })
    } else if (hashOf(current) !== record.hash) {
      detached.add(key)
      changes.push({ kind: ChangeKind.KeptEdited, key, script: record.script })
    } else if (source !== null && failed.has(source)) {
      records[key] = record
      changes.push({ kind: ChangeKind.KeptSourceFailed, key, script: record.script })
    } else if (!selectedByKey.has(key)) {
      delete scripts[record.script]
      changes.push({ kind: ChangeKind.Removed, key, script: record.script })
    } else {
      assigned.set(key, record.script)
    }
  }

  const fresh = sortBy(
    selected.filter((candidate) => !detached.has(keyOf(candidate)) && !assigned.has(keyOf(candidate))),
    [(candidate) => candidate.name, (candidate) => SOURCE_ORDER.indexOf(candidate.source)],
  )
  const sourcesByName = new Map<string, number>()
  for (const candidate of selected) sourcesByName.set(candidate.name, (sourcesByName.get(candidate.name) ?? 0) + 1)
  const entriesByKey = new Map(selected.map((candidate) => [keyOf(candidate), entryOf({ candidate, project })]))
  const takenNames = new Set([...Object.keys(scripts), ...assigned.values()])
  const serviceEnvNames = new Set<string>()
  for (const [name, entry] of Object.entries(scripts)) {
    if (isServiceEntry(entry) && ![...assigned.values()].includes(name)) serviceEnvNames.add(serviceEnvNameOf(name))
  }
  for (const [key, name] of assigned) {
    if (isServiceEntry(entriesByKey.get(key))) serviceEnvNames.add(serviceEnvNameOf(name))
  }

  for (const candidate of fresh) {
    const key = keyOf(candidate)
    const service = isServiceEntry(entriesByKey.get(key))
    const prefixed = `${candidate.source}:${candidate.name}`
    const preferred = (sourcesByName.get(candidate.name) ?? 0) > 1 ? prefixed : candidate.name
    const name = firstFreeName({ preferred, prefixed, takenNames, serviceEnvNames, service })
    takenNames.add(name)
    if (service) serviceEnvNames.add(serviceEnvNameOf(name))
    assigned.set(key, name)
  }

  for (const [key, name] of sortBy([...assigned], [([, name]) => name, ([key]) => key])) {
    const entry = entriesByKey.get(key)
    if (entry === undefined) continue
    const previous = scripts[name]
    scripts[name] = entry
    records[key] = { script: name, hash: hashOf(entry) }
    const kind = previous === undefined ? ChangeKind.Added : hashOf(previous) === hashOf(entry) ? ChangeKind.Unchanged : ChangeKind.Updated
    changes.push({ kind, key, script: name })
  }

  const setup = planSetup({ config: base, state, setupCommand })
  changes.push(...setup.changes)

  const config: Record<string, unknown> = { ...base, scripts }
  delete config[STATE_KEY]
  if (setup.worktree === undefined) delete config.worktree
  else config.worktree = setup.worktree
  const nextState: State = {
    version: STATE_VERSION,
    scripts: Object.fromEntries(sortBy(Object.entries(records), [([key]) => key])),
    detached: [...detached].sort(),
    setup: setup.recorded,
    setupDetached: setup.detached,
  }
  config[STATE_KEY] = nextState

  return { config, changes, warnings: serviceCollisionsOf(scripts) }
}

interface FirstFreeNameInput {
  preferred: string
  prefixed: string
  takenNames: Set<string>
  serviceEnvNames: Set<string>
  service: boolean
}

function firstFreeName({ preferred, prefixed, takenNames, serviceEnvNames, service }: FirstFreeNameInput): string {
  const isFree = (name: string) => (takenNames.has(name) ? false : service ? !serviceEnvNames.has(serviceEnvNameOf(name)) : true)
  for (const name of [preferred, prefixed]) {
    if (isFree(name)) return name
  }
  for (let suffix = 2; ; suffix++) {
    const name = `${prefixed}-${suffix}`
    if (isFree(name)) return name
  }
}

interface PlanSetupInput {
  config: Record<string, unknown>
  state: State
  setupCommand: string | null
}

interface SetupPlan {
  worktree: Record<string, unknown> | undefined
  recorded: string | null
  detached: boolean
  changes: Change[]
}

function planSetup({ config, state, setupCommand }: PlanSetupInput): SetupPlan {
  const worktree = config.worktree === undefined ? undefined : objectField({ config, field: 'worktree' })
  const rawSetup = worktree?.setup
  const commands = normalizeCommands(rawSetup)
  const previousIndex = state.setup === null ? -1 : commands.indexOf(state.setup)
  const userDeleted = state.setup !== null ? previousIndex === -1 : false
  const detached = state.setupDetached ? true : userDeleted
  const changes: Change[] = []
  if (userDeleted) changes.push({ kind: ChangeKind.SetupKeptDeleted })
  const unchanged = { worktree, recorded: detached ? null : state.setup, detached, changes }
  if (detached) return unchanged
  if (setupCommand === null) {
    if (previousIndex === -1) return unchanged
    const next = commands.filter((_, index) => index !== previousIndex)

    return { worktree: withSetup({ worktree, commands: next }), recorded: null, detached, changes: [{ kind: ChangeKind.SetupRemoved }] }
  }
  if (previousIndex === -1) {
    if (commands.includes(setupCommand)) return { ...unchanged, recorded: null }

    return { worktree: withSetup({ worktree, commands: [...commands, setupCommand] }), recorded: setupCommand, detached, changes: [{ kind: ChangeKind.SetupAdded }] }
  }
  if (commands[previousIndex] === setupCommand) return { ...unchanged, recorded: setupCommand }
  const next = commands.map((command, index) => (index === previousIndex ? setupCommand : command))

  return { worktree: withSetup({ worktree, commands: next }), recorded: setupCommand, detached, changes: [{ kind: ChangeKind.SetupUpdated }] }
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

function sourceOfKey(key: string): SourceKind | null {
  const prefix = key.slice(0, key.indexOf(':'))
  return SOURCE_ORDER.find((source) => source === prefix) ?? null
}

interface CandidateProjectInput {
  candidate: Candidate
  project: Pick<ProjectConfig, 'include' | 'exclude' | 'services' | 'servicePatterns' | 'portEnv'>
}

function isSelected({ candidate, project }: CandidateProjectInput): boolean {
  const names = [candidate.name, keyOf(candidate)]
  const included = project.include === undefined ? true : project.include.some((pattern) => names.some((name) => matchesGlob({ pattern, name })))
  const excluded = project.exclude.some((pattern) => names.some((name) => matchesGlob({ pattern, name })))
  return included ? !excluded : false
}

export function entryOf({ candidate, project }: CandidateProjectInput): ScriptEntry {
  const override = project.services[keyOf(candidate)] ?? project.services[candidate.name]
  const patterns = project.servicePatterns ?? DEFAULT_SERVICE_PATTERNS
  const service = override === undefined ? patterns.some((pattern) => matchesGlob({ pattern, name: candidate.name })) : override !== false
  if (!service) return { command: candidate.command }
  const portEnv = typeof override === 'object' ? (override.portEnv ?? project.portEnv) : project.portEnv
  const command = portEnv.length === 0 ? candidate.command : `env ${portEnv.map((name) => `${name}="$PASEO_PORT"`).join(' ')} ${candidate.command}`
  return { type: 'service', command }
}

interface MatchesGlobInput {
  pattern: string
  name: string
}

export function matchesGlob({ pattern, name }: MatchesGlobInput): boolean {
  const regex = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`)
  return regex.test(name)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
