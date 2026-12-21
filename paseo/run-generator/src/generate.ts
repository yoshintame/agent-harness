import { existsSync, lstatSync, readFileSync, renameSync, type Stats, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { match } from 'ts-pattern'

import { type GeneratorConfig, type ProjectConfig, SourceKind } from './config'
import { addLocalExclude, isIgnored, isTracked, mainCheckoutOf, topLevelOf } from './git'
import { type Change, planConfig } from './plan'
import { readMiseTasks, readPackageScripts, type SourceResult } from './sources'
import { JsonObjectSchema, parseJson, realpathOr } from './util'

export const CONFIG_FILE = 'paseo.json'

export enum Outcome {
  Written = 'written',
  Unchanged = 'unchanged',
  SkippedTracked = 'skipped-tracked',
  DryRun = 'dry-run',
}

export interface ProjectResult {
  root: string
  outcome: Outcome
  changes: Change[]
  warnings: string[]
  seeded: boolean
  excludeFile: string | null
  config: Record<string, unknown> | null
}

export interface RunContext {
  config: GeneratorConfig
  setupCommand: string
  env: NodeJS.ProcessEnv
  dryRun: boolean
}

export interface ResolvedProject {
  root: string
  mainCheckout: string
  git: boolean
  project: ProjectConfig
}

interface ConfigFile {
  text: string | null
  json: Record<string, unknown> | null
}

interface ResolveProjectInput {
  target: string
  config: GeneratorConfig
}

export function resolveProject({ target, config }: ResolveProjectInput): ResolvedProject {
  const absolute = resolve(target)
  if (!existsSync(absolute)) throw new Error(`no such directory: ${absolute}`)
  const topLevel = topLevelOf(absolute)
  const root = realpathOr(topLevel ?? absolute)
  const mainCheckout = topLevel === null ? root : realpathOr(mainCheckoutOf(root))
  const project = config.projects.find((candidate) => [root, mainCheckout].includes(realpathOr(candidate.path)))
  if (project === undefined) throw new Error(`${root} is not a trusted project; add its main checkout path to the generator config`)
  return { root, mainCheckout, git: topLevel !== null, project }
}

interface GenerateInput {
  resolved: ResolvedProject
  context: RunContext
  seed?: ConfigFile | null
}

export function generateProject({ resolved, context, seed = null }: GenerateInput): ProjectResult {
  const { root, project } = resolved
  const file = join(root, CONFIG_FILE)
  const skipped = { root, outcome: Outcome.SkippedTracked, changes: [], warnings: [], seeded: false, excludeFile: null, config: null }
  if (resolved.git && isTracked({ root, file: CONFIG_FILE })) return skipped
  const target = readConfigFile(file)
  const seededFrom = target.json === null ? (seed?.json ?? null) : null
  const results = project.sources.map((source) => ({ source, result: readSource({ source, root, project, env: context.env }) }))
  const plan = planConfig({
    existing: target.json ?? seededFrom,
    candidates: results.flatMap(({ result }) => (result.ok ? result.candidates : [])),
    failedSources: results.flatMap(({ source, result }) => (result.ok ? [] : [source])),
    project,
    setupCommand: project.worktreeSetup ? context.setupCommand : null,
  })
  const warnings = [...results.flatMap(({ source, result }) => (result.ok ? [] : [`${source} source skipped: ${result.error}`])), ...plan.warnings]
  const content = `${JSON.stringify(plan.config, null, 2)}\n`
  const planned = { root, changes: plan.changes, warnings, seeded: seededFrom !== null, config: plan.config }
  if (context.dryRun) return { ...planned, outcome: Outcome.DryRun, excludeFile: null }
  const unchanged = target.text === content
  if (!unchanged) writeAtomically({ file, content })
  const excludeFile = resolved.git && !isIgnored({ root, file: CONFIG_FILE }) ? addLocalExclude({ root, file: CONFIG_FILE }) : null
  return { ...planned, outcome: unchanged ? Outcome.Unchanged : Outcome.Written, excludeFile }
}

interface ProvisionInput {
  worktree: string
  context: RunContext
}

export function provisionWorktree({ worktree, context }: ProvisionInput): ProjectResult {
  const resolved = resolveProject({ target: worktree, config: context.config })
  return generateProject({ resolved, context, seed: seedOf(resolved) })
}

function seedOf({ root, mainCheckout }: ResolvedProject): ConfigFile | null {
  return match({ sameCheckout: root === mainCheckout, targetPresent: lstatOrNull(join(root, CONFIG_FILE)) !== null })
    .with({ sameCheckout: true }, { targetPresent: true }, () => null)
    .otherwise(() => (isTracked({ root: mainCheckout, file: CONFIG_FILE }) ? null : readConfigFile(join(mainCheckout, CONFIG_FILE))))
}

interface ReadSourceInput {
  source: SourceKind
  root: string
  project: ProjectConfig
  env: NodeJS.ProcessEnv
}

function readSource({ source, root, project, env }: ReadSourceInput): SourceResult {
  return match(source)
    .with(SourceKind.Package, () => readPackageScripts({ root, packageManager: project.packageManager }))
    .with(SourceKind.Mise, () => readMiseTasks({ root, env }))
    .exhaustive()
}

function readConfigFile(file: string): ConfigFile {
  const stats = lstatOrNull(file)
  if (stats === null) return { text: null, json: null }
  if (stats.isSymbolicLink()) throw new Error(`${file} is a symlink; Paseo only reads a regular paseo.json, so it is left alone`)
  const text = readFileSync(file, 'utf8')
  const parsed = parseJson({ text, schema: JsonObjectSchema, label: file })
  if (!parsed.ok) throw new Error(`${parsed.error}; left unchanged`)
  return { text, json: parsed.value }
}

function lstatOrNull(file: string): Stats | null {
  try {
    return lstatSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

interface WriteAtomicallyInput {
  file: string
  content: string
}

function writeAtomically({ file, content }: WriteAtomicallyInput): void {
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, content)
  renameSync(temp, file)
}
