#!/usr/bin/env bun
import { existsSync } from 'node:fs'
import { userInfo } from 'node:os'
import { isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'

import type { PaseoAgentHandle } from '@getpaseo/client@0.21.1'
import type { DaemonClient } from '@getpaseo/client@0.21.1/internal/daemon-client'

import { type AgentPlacement, withPaseoWorkspace, type WorkspaceSession } from './paseo-workspace.ts'
import { openReviewPool } from './review-slot.ts'
import { ExitCode, ReviewerExit } from './reviewer-exit.ts'
import { readBrief, withPaseo } from './run-reviewer.ts'

const LOCK_WAIT_MS = 10 * 60_000
const CHILD_ENV = { AGENT_HARNESS_CHILD: '1' }
export const START_TIME_UP = 'executor start ran out of time before the agent started'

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
    const started = await withPaseo(
      async ({ api, daemon }) =>
        startExecutor({
          session: { api },
          launch: args,
          prompt,
          lockDir: openReviewPool({ env: process.env, uid: userInfo().uid }),
          ownWorkspaceId: process.env.PASEO_WORKSPACE_ID || null,
          callerAgentId: await resolveCallerAgentId({ daemon, agentId: process.env.PASEO_AGENT_ID }),
        }),
      'start-executor',
    )
    process.stdout.write(`${JSON.stringify(started)}\n`)
    process.exit(ExitCode.Ok)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(error instanceof ReviewerExit ? error.code : ExitCode.ReviewFailed)
  }
}

interface ResolveCallerAgentIdInput {
  daemon: Pick<DaemonClient, 'fetchAgent'>
  agentId: string | undefined
}

export async function resolveCallerAgentId({ daemon, agentId }: ResolveCallerAgentIdInput): Promise<string | null> {
  const id = agentId?.trim()
  if (!id) return null
  const found = await daemon.fetchAgent(id).catch(() => null)

  return found?.agent.id === id ? id : null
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
    purpose: 'executor start',
    timeUpMessage: START_TIME_UP,
  }

  return withPaseoWorkspace(workspaceInput, async ({ createAgent }: AgentPlacement) => {
    const agent = await createAgent({
      config: {
        provider: launch.provider,
        ...(launch.mode ? { modeId: launch.mode } : {}),
        ...(launch.thinking ? { thinkingOptionId: launch.thinking } : {}),
      },
      env: CHILD_ENV,
      ...(launch.title ? { title: launch.title } : {}),
      ...(callerAgentId ? { parent: callerAgentId } : {}),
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
