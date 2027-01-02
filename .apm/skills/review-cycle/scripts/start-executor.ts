#!/usr/bin/env bun
import { existsSync } from 'node:fs'
import { userInfo } from 'node:os'
import { isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'

import type { PaseoAgentHandle } from '@getpaseo/client@0.21.1'

import { AgentRole, textsOf } from './agent-role.ts'
import { readBrief, readCaller, withPaseo } from './paseo-session.ts'
import { type AgentPlacement, withPaseoWorkspace, type WorkspaceSession } from './paseo-workspace.ts'
import { openReviewPool } from './review-slot.ts'
import { ExitCode, ReviewerExit } from './reviewer-exit.ts'

const LOCK_WAIT_MS = 10 * 60_000
const CHILD_ENV = { AGENT_HARNESS_CHILD: AgentRole.Executor }
export const START_TIME_UP = textsOf(AgentRole.Executor).timeUp

export interface ExecutorLaunch {
  worktree: string
  provider: string
  mode: string | null
  thinking: string | null
  title: string | null
  projectId: string | null
}

export interface StartedExecutor {
  agentId: string
  status: string | null
  provider: string
  cwd: string | null
  title: string | null
  workspaceId: string | null
}

interface CliArgs extends ExecutorLaunch {
  brief: string
}

if (import.meta.main) await main()

async function main(): Promise<void> {
  try {
    const args = parseCliArgs(process.argv.slice(2))
    const prompt = await readBrief(args.brief)
    const lockDir = openReviewPool({ env: process.env, uid: userInfo().uid, role: AgentRole.Executor })
    const started = await withPaseo('start-executor', async ({ api, daemon }) =>
      startExecutor({ session: { api }, launch: args, prompt, lockDir, ...(await readCaller({ daemon, env: process.env })) }),
    )
    process.stdout.write(`${JSON.stringify(started)}\n`)
    process.exit(ExitCode.Ok)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(error instanceof ReviewerExit ? error.code : ExitCode.ReviewFailed)
  }
}

export interface StartExecutorInput {
  session: WorkspaceSession
  launch: ExecutorLaunch
  prompt: string
  lockDir: string
  ownWorkspaceId: string | null
  callerAgentId: string | null
  deadline?: number
}

export function startExecutor({ session, launch, prompt, lockDir, ownWorkspaceId, callerAgentId, deadline }: StartExecutorInput): Promise<StartedExecutor> {
  const workspaceInput = {
    session,
    worktree: launch.worktree,
    projectId: launch.projectId,
    ownWorkspaceId,
    callerAgentId,
    lockDir,
    deadline: deadline ?? Date.now() + LOCK_WAIT_MS,
    role: AgentRole.Executor,
  }

  return withPaseoWorkspace(workspaceInput, async ({ createAgent }: AgentPlacement) => {
    const agent = await createAgent({
      config: {
        provider: launch.provider,
        ...(launch.mode ? { modeId: launch.mode } : {}),
        ...(launch.thinking ? { thinkingOptionId: launch.thinking } : {}),
        ...(launch.provider.startsWith('claude/') ? { options: { extraArgs: { agent: 'general-purpose' } } } : {}),
      },
      env: CHILD_ENV,
      ...(launch.title ? { title: launch.title } : {}),
      prompt,
    })

    return describeAgent({ agent, launch })
  })
}

function describeAgent({ agent, launch }: { agent: PaseoAgentHandle; launch: ExecutorLaunch }): StartedExecutor {
  return { agentId: agent.id, status: agent.status, provider: launch.provider, cwd: agent.cwd, title: launch.title, workspaceId: agent.workspaceId }
}

function parseCliArgs(argv: string[]): CliArgs {
  const { values } = (() => {
    try {
      return parseArgs({
        args: argv,
        options: {
          worktree: { type: 'string' },
          provider: { type: 'string' },
          mode: { type: 'string' },
          thinking: { type: 'string' },
          title: { type: 'string' },
          project: { type: 'string' },
          brief: { type: 'string' },
        },
        strict: true,
        allowPositionals: false,
      })
    } catch (error) {
      throw new ReviewerExit(ExitCode.BadInput, `${error instanceof Error ? error.message : String(error)}\n${getUsageText()}`)
    }
  })()

  const { worktree, provider, brief } = values
  if (worktree === undefined || provider === undefined || brief === undefined) {
    throw new ReviewerExit(ExitCode.BadInput, `--worktree, --provider and --brief are required\n${getUsageText()}`)
  }
  if (!isAbsolute(worktree) || !existsSync(worktree)) throw new ReviewerExit(ExitCode.BadInput, `--worktree must be an existing absolute path: ${worktree}`)

  return {
    worktree,
    provider,
    brief,
    mode: values.mode || null,
    thinking: values.thinking || null,
    title: values.title || null,
    projectId: values.project || null,
  }
}

function getUsageText(): string {
  return [
    'usage: start-executor.ts --worktree <abs> --provider <provider/model> --brief <file|-> [--mode <id>] [--thinking <id>] [--title <s>] [--project <paseo-project-id>]',
    'prints {"agentId", "status", "provider", "cwd", "title", "workspaceId"} as JSON on stdout',
  ].join('\n')
}
