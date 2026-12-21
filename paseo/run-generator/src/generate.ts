import { constants, copyFileSync, existsSync, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { match } from 'ts-pattern'

import { type GeneratorConfig, messageOf, type ProjectConfig, SourceKind } from './config'
import { addLocalExclude, isIgnored, isTracked, mainCheckoutOf, topLevelOf } from './git'
import { type Change, isRecord, planConfig } from './plan'
import { type Candidate, readMiseTasks, readPackageScripts, type SourceResult } from './sources'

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
  setupCommand: string | null
  env: NodeJS.ProcessEnv
  dryRun: boolean
}

export interface ResolvedProject {
  root: string
  mainCheckout: string
  git: boolean
  project: ProjectConfig
}

interface ResolveProjectInput {
  target: string
  config: GeneratorConfig
}

export function resolveProject({ target, config }: ResolveProjectInput): ResolvedProject {
  const absolute = resolve(target)
  if (!existsSync(absolute)) throw new Error(`no such directory: ${absolute}`)
  const topLevel = topLevelOf(absolute)
  const root = canonical(topLevel ?? absolute)
  const mainCheckout = topLevel === null ? root : canonical(mainCheckoutOf(root))
  const project = config.projects.find((candidate) => [root, mainCheckout].includes(canonical(candidate.path)))
  if (project === undefined) throw new Error(`${root} is not a trusted project; add its main checkout path to the generator config`)
  return { root, mainCheckout, git: topLevel !== null, project }
}

interface GenerateInput {
  resolved: ResolvedProject
  context: RunContext
  seeded?: boolean
}

export function generateProject({ resolved, context, seeded = false }: GenerateInput): ProjectResult {
  const { root, project } = resolved
  const file = join(root, CONFIG_FILE)
  const base = { root, seeded, warnings: [] as string[], changes: [] as Change[], excludeFile: null, config: null }
  if (resolved.git && isTracked({ root, file: CONFIG_FILE })) return { ...base, outcome: Outcome.SkippedTracked }
  const existing = readExisting(file)
  const results = project.sources.map((source) => ({ source, result: readSource({ source, root, project, env: context.env }) }))
  const candidates: Candidate[] = results.flatMap(({ result }) => (result.ok ? result.candidates : []))
  const failedSources = results.flatMap(({ source, result }) => (result.ok ? [] : [source]))
  const sourceWarnings = results.flatMap(({ source, result }) => (result.ok ? [] : [`${source} source skipped: ${result.error}`]))
  const plan = planConfig({ existing, candidates, failedSources, project, setupCommand: project.worktreeSetup ? context.setupCommand : null })
  const warnings = [...sourceWarnings, ...plan.warnings]
  const content = `${JSON.stringify(plan.config, null, 2)}\n`
  const current = existsSync(file) ? readFileSync(file, 'utf8') : null
  if (context.dryRun) return { ...base, outcome: Outcome.DryRun, changes: plan.changes, warnings, config: plan.config }
  if (current !== content) writeAtomically({ file, content })
  const excludeFile = resolved.git && !isIgnored({ root, file: CONFIG_FILE }) ? addLocalExclude({ root, file: CONFIG_FILE }) : null
  return { ...base, outcome: current === content ? Outcome.Unchanged : Outcome.Written, changes: plan.changes, warnings, excludeFile, config: plan.config }
}

interface ProvisionInput {
  worktree: string
  context: RunContext
}

export function provisionWorktree({ worktree, context }: ProvisionInput): ProjectResult {
  const resolved = resolveProject({ target: worktree, config: context.config })
  const target = join(resolved.root, CONFIG_FILE)
  const source = join(resolved.mainCheckout, CONFIG_FILE)
  const canSeed = resolved.root !== resolved.mainCheckout ? (existsSync(target) ? false : existsSync(source)) : false
  const seedable = canSeed ? !isTracked({ root: resolved.mainCheckout, file: CONFIG_FILE }) : false
  if (seedable && !context.dryRun) copyFileSync(source, target, constants.COPYFILE_EXCL)
  return generateProject({ resolved, context, seeded: seedable })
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

function readExisting(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) {
    if (isDanglingLink(file)) throw new Error(`${file} is a dangling symlink; Paseo only reads a regular paseo.json`)
    return null
  }
  if (lstatSync(file).isSymbolicLink()) throw new Error(`${file} is a symlink; Paseo only reads a regular paseo.json, so it is left alone`)
  let json: unknown
  try {
    json = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`${file} is not valid JSON, left unchanged: ${messageOf(error)}`)
  }
  if (!isRecord(json)) throw new Error(`${file} must hold a JSON object, left unchanged`)
  return json
}

function isDanglingLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink()
  } catch {
    return false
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

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}
