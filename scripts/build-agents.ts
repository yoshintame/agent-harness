#!/usr/bin/env bun
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { defineCommand, runMain } from 'citty'
import { exportedVersion, exportSubdir, orchestratorSentinel, repoRoot, vendorDir } from './vendor/shared'

interface Agent {
  name: string
  description: string
  tools?: string
  model?: string
  layers: string[]
}

export const subagents: Agent[] = [
  {
    name: 'general-purpose',
    description:
      'Default subagent for any delegated task — code and config changes, investigation across many files, research on the web, multi-step mechanical work. Has no Skill tool and no MCP; when a task needs a skill, name its SKILL.md path in the prompt.',
    tools: 'Agent, Bash, Read, Edit, Write, WebFetch, WebSearch',
    layers: ['roles/executor', 'env/claude-executor'],
  },
  {
    name: 'lean',
    description:
      'Исполнитель полностью расписанной механической задачи — правки файлов, короткие скрипты, коммиты по готовому плану. Без MCP и без скилов, чтобы стартовый контекст был маленьким. Не для исследования, ресёрча и задач, где план ещё надо придумать.',
    tools: 'Bash, Read, Edit, Write',
    model: 'sonnet',
    layers: ['roles/executor', 'env/claude-executor'],
  },
  {
    name: 'reviewer',
    description: 'Ревьюер диффа только для чтения — запускается скриптом /review-cycle.',
    tools: 'Bash, Read',
    layers: ['roles/reviewer'],
  },
]

const orchestrator: Agent = {
  name: 'orchestrator',
  description:
    'Main-session orchestrator — runs the conversation with the user, decides with them, records conclusions and delegates mechanical work to subagents. Selected via the `agent` setting or `claude --agent orchestrator`; not for delegation.',
  layers: ['roles/main', 'env/claude-main'],
}

export class BuildError extends Error {}

export function agentText({ layers, ...frontmatter }: Agent, ...intro: string[]): string {
  const header = ['---', ...Object.entries(frontmatter).map(([key, value]) => `${key}: ${value}`), '---'].join('\n')
  const texts = layers.map((layer) => readFileSync(join(repoRoot, 'shared', 'prompts', `${layer}.md`), 'utf8'))
  return `${[header, ...intro, ...texts].map((part) => part.trim()).join('\n\n')}\n`
}

export function orchestratorText(vendor = vendorDir): string {
  return agentText(orchestrator, orchestratorSentinel, patchedSystemPrompt(vendor))
}

function patchedSystemPrompt(vendor: string): string {
  const file = join(exportSubdir, 'system-prompt.md')
  const original = join(vendor, file)
  const patch = join(vendor, 'system-prompt.patch')
  if (!existsSync(original)) throw new BuildError(`missing ${original}: run \`bun scripts/vendor-claude-code.ts\` first`)
  if (!existsSync(patch)) throw new BuildError(`missing ${patch}: it holds our changes to the Claude Code system prompt`)

  const tmp = mkdtempSync(join(tmpdir(), 'build-agents-'))
  try {
    const copy = join(tmp, file)
    mkdirSync(dirname(copy))
    writeFileSync(copy, readFileSync(original))
    const { exitCode, stderr } = Bun.spawnSync(['git', 'apply', patch], { cwd: tmp, env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(tmp) } })
    if (exitCode === 0) return readFileSync(copy, 'utf8')
    throw new BuildError(
      `${patch} does not apply to the system prompt of Claude Code ${exportedVersion(join(vendor, exportSubdir)) ?? 'unknown'}:\n${stderr.toString().trim()}\norchestrator.md was not changed. Update the patch as described in AGENTS.md, then run \`bun scripts/build-agents.ts\`.`,
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

export function buildAgents(): void {
  for (const agent of subagents) write(agent.name, agentText(agent))
  write(orchestrator.name, orchestratorText())
}

function write(name: string, text: string): void {
  const path = join(repoRoot, 'claude', 'agents', `${name}.md`)
  writeFileSync(path, text)
  console.log(`wrote ${relative(repoRoot, path)} (${Buffer.byteLength(text)} bytes)`)
}

const main = defineCommand({
  meta: {
    name: 'build-agents',
    description: 'Build claude/agents/*.md from shared/prompts; the gitignored orchestrator.md also gets the patched Claude Code system prompt from vendor/',
  },
  run() {
    try {
      buildAgents()
    } catch (error) {
      if (!(error instanceof BuildError)) throw error
      console.error(error.message)
      process.exit(1)
    }
  },
})

if (import.meta.main) await runMain(main)
