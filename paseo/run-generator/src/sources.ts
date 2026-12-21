import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'

import { z } from 'zod'

import { PackageManager, SourceKind } from './config'
import { messageOf, parseJson, realpathOr, shellWord } from './util'

export interface Candidate {
  source: SourceKind
  name: string
  command: string
}

export type SourceResult = { ok: true; candidates: Candidate[] } | { ok: false; error: string }

const LIFECYCLE_SCRIPTS = new Set([
  'install',
  'preinstall',
  'postinstall',
  'uninstall',
  'preuninstall',
  'postuninstall',
  'prepare',
  'prepublish',
  'prepublishOnly',
  'prepack',
  'postpack',
  'publish',
  'version',
  'preversion',
  'postversion',
  'dependencies',
])

const LOCKFILES = [
  ['bun.lock', PackageManager.Bun],
  ['bun.lockb', PackageManager.Bun],
  ['pnpm-lock.yaml', PackageManager.Pnpm],
  ['yarn.lock', PackageManager.Yarn],
  ['package-lock.json', PackageManager.Npm],
  ['npm-shrinkwrap.json', PackageManager.Npm],
] as const satisfies readonly (readonly [string, PackageManager])[]

const PackageJsonSchema = z.looseObject({
  packageManager: z.string().optional(),
  scripts: z.record(z.string(), z.unknown()).optional(),
})

interface ReadPackageScriptsInput {
  root: string
  packageManager?: PackageManager
}

export function readPackageScripts({ root, packageManager }: ReadPackageScriptsInput): SourceResult {
  const file = join(root, 'package.json')
  if (!existsSync(file)) return { ok: true, candidates: [] }
  const parsed = parseJson({ text: readFileSync(file, 'utf8'), schema: PackageJsonSchema, label: 'package.json' })
  if (!parsed.ok) return parsed
  const scripts = parsed.value.scripts ?? {}
  const manager = packageManager ?? detectPackageManager({ root, declared: parsed.value.packageManager })
  const names = Object.keys(scripts).filter((name) => typeof scripts[name] === 'string')
  const candidates = names
    .filter((name) => !isLifecycleScript({ name, names }))
    .map((name) => ({ source: SourceKind.Package, name, command: `${manager} run ${shellWord(name)}` }))

  return { ok: true, candidates }
}

interface IsLifecycleScriptInput {
  name: string
  names: string[]
}

function isLifecycleScript({ name, names }: IsLifecycleScriptInput): boolean {
  if (LIFECYCLE_SCRIPTS.has(name)) return true
  const base = name.startsWith('pre') ? name.slice(3) : name.startsWith('post') ? name.slice(4) : null

  return base === null ? false : names.includes(base)
}

interface DetectPackageManagerInput {
  root: string
  declared: string | undefined
}

export function detectPackageManager({ root, declared }: DetectPackageManagerInput): PackageManager {
  const declaredName = declared?.split('@')[0]
  const fromField = Object.values(PackageManager).find((manager) => manager === declaredName)
  if (fromField) return fromField
  const fromLockfile = LOCKFILES.find(([lockfile]) => existsSync(join(root, lockfile)))

  return fromLockfile?.[1] ?? PackageManager.Npm
}

const MiseTasksSchema = z.array(
  z.looseObject({
    name: z.string().min(1),
    source: z.string().optional(),
    hide: z.boolean().optional(),
    global: z.boolean().optional(),
  }),
)

interface ReadMiseTasksInput {
  root: string
  env?: NodeJS.ProcessEnv
  mise?: string
}

export function readMiseTasks({ root, env = process.env, mise = 'mise' }: ReadMiseTasksInput): SourceResult {
  const result = spawnSync(mise, ['tasks', 'ls', '--json'], { cwd: root, env, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code

    return code === 'ENOENT' ? { ok: true, candidates: [] } : { ok: false, error: `mise tasks ls failed: ${messageOf(result.error)}` }
  }
  if (result.status !== 0) return { ok: false, error: `mise tasks ls exited with ${result.status}: ${lastLines(result.stderr)}` }
  const parsed = parseJson({ text: result.stdout, schema: MiseTasksSchema, label: 'mise tasks ls output' })
  if (!parsed.ok) return parsed
  const realRoot = realpathOr(root)
  const candidates = parsed.value
    .filter((task) => task.hide !== true)
    .filter((task) => task.global !== true)
    .filter((task) => task.source !== undefined && isInside({ root: realRoot, path: realpathOr(task.source) }))
    .map((task) => ({ source: SourceKind.Mise, name: task.name, command: `mise run ${shellWord(task.name)}` }))

  return { ok: true, candidates }
}

interface IsInsideInput {
  root: string
  path: string
}

function isInside({ root, path }: IsInsideInput): boolean {
  const rel = relative(root, path)

  return rel === '' ? true : !rel.startsWith('..') && !isAbsolute(rel)
}

function lastLines(text: string): string {
  return text.trim().split('\n').slice(-5).join('\n')
}
