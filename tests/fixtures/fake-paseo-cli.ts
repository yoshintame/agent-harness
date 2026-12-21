import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

interface FakeAgent {
  id: string
  name: string | null
  workspaceId: string
  labels: Record<string, string>
  archivedAt: string | null
}

interface FakeWorkspace {
  workspaceId: string
  cwd: string
  title: string | null
}

interface FakeState {
  agents: FakeAgent[]
  workspaces: FakeWorkspace[]
  failRun?: 'before-create' | 'after-create' | 'malformed'
  failLsAfterRun?: boolean
  hideRunAgentFromLs?: number
  runDelayMs?: number
  ranOnce?: boolean
  nextId?: number
}

const home = process.env.PASEO_HOME
if (!home || !existsSync(join(home, 'fake-state.json'))) {
  process.stderr.write('fake paseo: PASEO_HOME has no fake-state.json\n')
  process.exit(90)
}
const statePath = join(home, 'fake-state.json')
const state = JSON.parse(readFileSync(statePath, 'utf8')) as FakeState
const args = process.argv.slice(2)
appendFileSync(join(home, 'fake-calls.jsonl'), `${JSON.stringify(args)}\n`)

const save = () => {
  writeFileSync(statePath, JSON.stringify(state, null, 2))
  mkdirSync(join(home, 'projects'), { recursive: true })
  writeFileSync(
    join(home, 'projects', 'workspaces.v2.json'),
    JSON.stringify(state.workspaces.map((w) => ({ workspaceId: w.workspaceId, cwd: w.cwd, title: w.title, displayName: 'main', archivedAt: null }))),
  )
}

const flag = (name: string) => {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

if (args[0] === 'ls') {
  if (state.failLsAfterRun && state.ranOnce) {
    process.stderr.write('fake paseo: daemon unreachable\n')
    process.exit(1)
  }
  const label = flag('--label')
  const hidden = new Set<string>()
  if (state.ranOnce && state.hideRunAgentFromLs !== undefined && state.hideRunAgentFromLs > 0) {
    state.hideRunAgentFromLs -= 1
    for (const agent of state.agents) if (agent.labels.handoff !== undefined) hidden.add(agent.id)
    save()
  }
  const listed = state.agents.filter((agent) => {
    if (hidden.has(agent.id)) return false
    if (!args.includes('-a') && agent.archivedAt !== null) return false
    if (label === undefined) return true
    const [key, value] = label.split('=')
    return agent.labels[key] === value
  })
  process.stdout.write(JSON.stringify(listed.map((a) => ({ id: a.id, name: a.name, workspaceId: a.workspaceId, labels: a.labels, archivedAt: a.archivedAt }))))
} else if (args[0] === 'workspace' && args[1] === 'ls') {
  process.stdout.write(JSON.stringify(state.workspaces.map((w) => ({ workspaceId: w.workspaceId, name: w.title ?? 'main', cwd: w.cwd }))))
} else if (args[0] === 'workspace' && args[1] === 'rename') {
  const workspace = state.workspaces.find((w) => w.workspaceId === args[2])
  if (!workspace) {
    process.stderr.write(`fake paseo: no workspace ${args[2]}\n`)
    process.exit(1)
  }
  workspace.title = args[3] ?? null
  save()
} else if (args[0] === 'run') {
  if (state.runDelayMs) Bun.sleepSync(state.runDelayMs)
  Object.assign(state, JSON.parse(readFileSync(statePath, 'utf8')) as FakeState)
  state.ranOnce = true
  const workspaceId = flag('--workspace')
  if (!workspaceId || !state.workspaces.some((w) => w.workspaceId === workspaceId)) {
    save()
    process.stderr.write('fake paseo: run needs a known --workspace\n')
    process.exit(1)
  }
  if (state.failRun === 'before-create') {
    save()
    process.stderr.write('fake paseo: provider unavailable\n')
    process.exit(1)
  }
  const id = `agent-${(state.nextId = (state.nextId ?? 0) + 1)}`
  const [key, value] = (flag('--label') ?? '=').split('=')
  const labels: Record<string, string> = key ? { [key]: value } : {}
  if (process.env.PASEO_AGENT_ID) labels['paseo.parent-agent-id'] = process.env.PASEO_AGENT_ID
  state.agents.push({ id, name: flag('--title') ?? null, workspaceId, labels, archivedAt: null })
  save()
  if (state.failRun === 'after-create') {
    process.stderr.write('fake paseo: connection lost\n')
    process.exit(1)
  }
  if (state.failRun === 'malformed') {
    process.stdout.write('Using workspace\n')
    process.exit(0)
  }
  process.stdout.write(JSON.stringify({ agentId: id, status: 'running', provider: flag('--provider'), title: flag('--title') }))
} else {
  process.stderr.write(`fake paseo: unsupported ${args.join(' ')}\n`)
  process.exit(2)
}
