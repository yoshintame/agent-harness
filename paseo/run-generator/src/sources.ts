import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, isAbsolute } from 'node:path'

import { z } from 'zod'

import { messageOf, SourceKind } from './config'

export interface Candidate {
  source: SourceKind
  name: string
  command: string
}

export type SourceResult = { ok: true; candidates: Candidate[] } | { ok: false; error: string }

export type PackageManager = 'bun' | 'npm' | 'pnpm' | 'yarn'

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

const LOCKFILES: readonly (readonly [string, PackageManager])[] = [
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
]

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
  let json: unknown
  try {
    json = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    return { ok: false, error: `package.json is not valid JSON: ${messageOf(error)}` }
  }
  const parsed = PackageJsonSchema.safeParse(json)
  if (!parsed.success) return { ok: false, error: `package.json is invalid: ${z.prettifyError(parsed.error)}` }
  const scripts = parsed.data.scripts ?? {}
  const manager = packageManager ?? detectPackageManager({ root, declared: parsed.data.packageManager })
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
  const fromField = LOCKFILES.map(([, manager]) => manager).find((manager) => manager === declaredName)
  if (fromField) return fromField
  const fromLockfile = LOCKFILES.find(([lockfile]) => existsSync(join(root, lockfile)))

  return fromLockfile?.[1] ?? 'npm'
}

const MiseTaskSchema = z.looseObject({
  name: z.string().min(1),
  source: z.string().optional(),
  hide: z.boolean().optional(),
  global: z.boolean().optional(),
})

interface ReadMiseTasksInput {
  root: string
  env?: NodeJS.ProcessEnv
  mise?: string
}

export function readMiseTasks({ root, env = process.env, mise = 'mise' }: ReadMiseTasksInput): SourceResult {
  const result = spawnSync(mise, ['tasks', 'ls', '--json'], { cwd: root, env, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code

    return code === 'ENOENT' ? { ok: true, candidates: [] } : { ok: false, error: `mise tasks ls failed: ${result.error.message}` }
  }
  if (result.status !== 0) return { ok: false, error: `mise tasks ls exited with ${result.status}: ${lastLines(result.stderr)}` }
  let json: unknown
  try {
    json = JSON.parse(result.stdout)
  } catch (error) {
    return { ok: false, error: `mise tasks ls printed invalid JSON: ${messageOf(error)}` }
  }
  const parsed = z.array(MiseTaskSchema).safeParse(json)
  if (!parsed.success) return { ok: false, error: `mise tasks ls printed unexpected JSON: ${z.prettifyError(parsed.error)}` }
  const realRoot = realpathOr(root)
  const candidates = parsed.data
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

function realpathOr(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function lastLines(text: string): string {
  return text.trim().split('\n').slice(-5).join('\n')
}

const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/

export function shellWord(value: string): string {
  return SAFE_WORD.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`
}
