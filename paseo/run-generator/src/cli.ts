#!/usr/bin/env bun
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { match } from 'ts-pattern'

import { defaultConfigPath, type GeneratorConfig, loadConfig } from './config'
import { generateProject, Outcome, type ProjectResult, provisionWorktree, resolveProject, type RunContext } from './generate'
import { type Change, ScriptChangeKind, SetupChangeKind } from './plan'
import { messageOf, shellWord } from './util'

const USAGE = `Usage: paseo-run-generator <command> [options]

Generate a local paseo.json (Run scripts and services) from package.json
scripts and mise tasks of trusted projects.

Commands:
  generate [path...]   Generate paseo.json for the trusted projects that contain
                       the given paths (default: the current directory)
  generate --all       Generate paseo.json for every trusted project
  provision <worktree> Seed a new worktree with the main checkout's local
                       paseo.json and regenerate it there (for worktrees created
                       outside Paseo, e.g. by worktrunk)
  projects             List trusted projects from the config

Options:
  --config <path>      Generator config (default: $PASEO_RUN_GENERATOR_CONFIG or
                       $XDG_CONFIG_HOME/paseo-run-generator/config.json)
  --dry-run            Print the planned paseo.json without writing anything
  --json               Print results as JSON
  -h, --help           Show this help
`

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      all: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const [command, ...targets] = positionals
  if (values.help || command === undefined) {
    process.stdout.write(USAGE)
    return command === undefined && !values.help ? 2 : 0
  }
  const home = env.HOME ?? homedir()
  const configPath = resolve(values.config ?? defaultConfigPath(env))
  const config = loadConfig({ path: configPath, home })
  const context: RunContext = { config, env, dryRun: values['dry-run'] ?? false, setupCommand: setupCommandOf({ config, configPath }) }
  const json = values.json ?? false

  return match(command)
    .with('generate', () => runGenerate({ context, targets: values.all ? config.projects.map(({ path }) => path) : targets.length > 0 ? targets : [process.cwd()], json }))
    .with('provision', () => {
      const [worktree] = targets
      if (worktree === undefined || targets.length > 1) throw new Error('provision takes exactly one worktree path')
      return report({ results: [runSafely(() => provisionWorktree({ worktree, context }))], json })
    })
    .with('projects', () => listProjects({ config, json }))
    .otherwise(() => {
      process.stderr.write(`unknown command: ${command}\n\n${USAGE}`)
      return 2
    })
}

interface SetupCommandInput {
  config: GeneratorConfig
  configPath: string
}

function setupCommandOf({ config, configPath }: SetupCommandInput): string {
  const generator = config.provisionCommand ?? `bun ${shellWord(realpathSync(import.meta.path))}`
  return `${generator} provision --config ${shellWord(configPath)} "$PASEO_WORKTREE_PATH"`
}

interface RunGenerateInput {
  context: RunContext
  targets: string[]
  json: boolean
}

function runGenerate({ context, targets, json }: RunGenerateInput): number {
  const results = targets.map((target) => runSafely(() => generateProject({ resolved: resolveProject({ target, config: context.config }), context })))
  return report({ results, json })
}

type Attempt = { ok: true; result: ProjectResult } | { ok: false; error: string }

function runSafely(run: () => ProjectResult): Attempt {
  try {
    return { ok: true, result: run() }
  } catch (error) {
    return { ok: false, error: messageOf(error) }
  }
}

interface ReportInput {
  results: Attempt[]
  json: boolean
}

function report({ results, json }: ReportInput): number {
  if (json) process.stdout.write(`${JSON.stringify(results, null, 2)}\n`)
  else for (const attempt of results) process.stdout.write(attempt.ok ? describe(attempt.result) : `error: ${attempt.error}\n`)
  return results.every((attempt) => attempt.ok) ? 0 : 1
}

const SCRIPT_CHANGE_LABELS = {
  [ScriptChangeKind.Added]: 'added',
  [ScriptChangeKind.Updated]: 'updated',
  [ScriptChangeKind.Unchanged]: 'unchanged',
  [ScriptChangeKind.Removed]: 'removed (no longer in its source)',
  [ScriptChangeKind.KeptEdited]: 'kept as edited by hand, no longer generated',
  [ScriptChangeKind.KeptDeleted]: 'stays deleted (removed by hand)',
  [ScriptChangeKind.KeptSourceFailed]: 'kept (its source could not be read)',
} as const satisfies Record<ScriptChangeKind, string>

const SETUP_CHANGE_LABELS = {
  [SetupChangeKind.Added]: 'provision step added',
  [SetupChangeKind.Updated]: 'provision step updated',
  [SetupChangeKind.Removed]: 'provision step removed',
  [SetupChangeKind.KeptDeleted]: 'provision step stays deleted (removed by hand)',
} as const satisfies Record<SetupChangeKind, string>

function describeChange(change: Change): string {
  return match(change)
    .with({ target: 'script' }, ({ kind, key, script }) => `  ${script}${key === script ? '' : ` <- ${key}`}: ${SCRIPT_CHANGE_LABELS[kind]}`)
    .with({ target: 'setup' }, ({ kind }) => `  worktree setup: ${SETUP_CHANGE_LABELS[kind]}`)
    .exhaustive()
}

function describe(result: ProjectResult): string {
  const lines = [
    `${result.root}: ${result.outcome}${result.seeded ? ' (seeded from the main checkout)' : ''}`,
    ...result.changes.map(describeChange),
    ...(result.excludeFile === null ? [] : [`  local git exclude: ${result.excludeFile}`]),
    ...result.warnings.map((warning) => `  warning: ${warning}`),
    ...(result.outcome === Outcome.DryRun ? [JSON.stringify(result.config, null, 2)] : []),
  ]
  return `${lines.join('\n')}\n`
}

interface ListProjectsInput {
  config: GeneratorConfig
  json: boolean
}

function listProjects({ config, json }: ListProjectsInput): number {
  if (json) process.stdout.write(`${JSON.stringify(config.projects, null, 2)}\n`)
  else for (const project of config.projects) process.stdout.write(`${project.path}  sources=${project.sources.join(',')}\n`)
  return 0
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`error: ${messageOf(error)}\n`)
      process.exit(1)
    },
  )
}
