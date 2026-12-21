import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

import { z } from 'zod'

import { messageOf, parseJson } from './util'

export enum SourceKind {
  Package = 'package',
  Mise = 'mise',
}

export const SOURCE_ORDER = [SourceKind.Package, SourceKind.Mise] as const

export enum PackageManager {
  Bun = 'bun',
  Npm = 'npm',
  Pnpm = 'pnpm',
  Yarn = 'yarn',
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

const ServiceOverrideSchema = z.union([
  z.boolean(),
  z.object({
    portEnv: z.array(z.string().regex(ENV_NAME)).optional(),
  }),
])

const ProjectSchema = z.object({
  path: z.string().min(1),
  sources: z
    .array(z.enum(SourceKind))
    .min(1)
    .refine((sources) => new Set(sources).size === sources.length, 'sources must not repeat a source')
    .default([SourceKind.Package, SourceKind.Mise]),
  include: z.array(z.string().min(1)).optional(),
  exclude: z.array(z.string().min(1)).default([]),
  services: z.record(z.string(), ServiceOverrideSchema).default({}),
  servicePatterns: z.array(z.string().min(1)).optional(),
  portEnv: z.array(z.string().regex(ENV_NAME)).default(['PORT']),
  packageManager: z.enum(PackageManager).optional(),
  worktreeSetup: z.boolean().default(true),
})

const ConfigSchema = z.object({
  provisionCommand: z.string().min(1).optional(),
  projects: z.array(ProjectSchema).default([]),
})

export type ServiceOverride = z.infer<typeof ServiceOverrideSchema>
export type ProjectConfig = z.infer<typeof ProjectSchema>
export type GeneratorConfig = z.infer<typeof ConfigSchema>

export const DEFAULT_SERVICE_PATTERNS = ['dev', 'dev:*', 'start', 'serve', 'preview', 'storybook']

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PASEO_RUN_GENERATOR_CONFIG) return env.PASEO_RUN_GENERATOR_CONFIG
  const configHome = env.XDG_CONFIG_HOME ?? join(env.HOME ?? homedir(), '.config')

  return join(configHome, 'paseo-run-generator', 'config.json')
}

interface LoadConfigInput {
  path: string
  home: string
}

export function loadConfig({ path, home }: LoadConfigInput): GeneratorConfig {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`cannot read generator config ${path}: ${messageOf(error)}`)
  }
  const parsed = parseJson({ text, schema: ConfigSchema, label: `generator config ${path}` })
  if (!parsed.ok) throw new Error(parsed.error)

  return { ...parsed.value, projects: parsed.value.projects.map((project) => ({ ...project, path: expandPath({ path: project.path, home }) })) }
}

interface ExpandPathInput {
  path: string
  home: string
}

export function expandPath({ path, home }: ExpandPathInput): string {
  const expanded = path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path
  if (!isAbsolute(expanded)) throw new Error(`project path must be absolute or start with ~/: ${path}`)

  return resolve(expanded)
}
