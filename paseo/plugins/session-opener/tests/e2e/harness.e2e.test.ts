import { afterEach, describe, expect, test } from 'bun:test'

import { checkPreconditions, createLayout, DaemonProcesses, E2E_ENABLED, type PaseoLayout, type ProcessEntry, processTreeOf, removeLayout, sleep, startIsolatedPaseo, stillRunning } from './harness'
import { type ResponsesStub, startResponsesStub } from './responses-stub'

const HARNESS_TIMEOUT_MS = 120_000
const SPAWN_WAIT_MS = 30_000

describe.skipIf(!E2E_ENABLED)('e2e harness: stopping the isolated daemons', () => {
  let stub: ResponsesStub | null = null
  let layout: PaseoLayout | null = null
  let daemons: DaemonProcesses | null = null

  afterEach(async () => {
    await daemons?.stopAll()
    stub?.stop()
    if (layout !== null) removeLayout(layout)
  })

  function setUp(): { stub: ResponsesStub; layout: PaseoLayout; daemons: DaemonProcesses } {
    checkPreconditions()
    stub = startResponsesStub()
    layout = createLayout()
    daemons = new DaemonProcesses()
    return { stub, layout, daemons }
  }

  test(
    'stopping while the daemon is still starting returns only once the launcher and the daemon it spawned are gone, and the start fails instead of going on',
    async () => {
      const { stub, layout, daemons } = setUp()
      const starting = startIsolatedPaseo({ layout, stubUrl: stub.url, daemons }).then(
        () => 'started',
        () => 'failed',
      )
      const tree = await spawnedTree({ daemons })

      await daemons.stopAll()

      expect({ start: await starting, processes: tree.length > 1, left: leftAfterStop(tree), running: daemons.pids() }).toEqual({ start: 'failed', processes: true, left: [], running: [] })
    },
    HARNESS_TIMEOUT_MS,
  )

  test(
    'stopping during a restart kills the daemon the restart launched, and no daemon is launched after the stop',
    async () => {
      const { stub, layout, daemons } = setUp()
      const paseo = await startIsolatedPaseo({ layout, stubUrl: stub.url, daemons })
      const [first] = daemons.pids()
      const firstTree = first === undefined ? [] : processTreeOf(first)
      const restarting = paseo.restart().then(
        () => 'restarted',
        () => 'failed',
      )
      const secondTree = await spawnedTree({ daemons, except: first })

      await daemons.stopAll()
      const restart = await restarting
      await paseo.stop()

      expect({ restart, firstLeft: leftAfterStop(firstTree), secondLeft: leftAfterStop(secondTree), running: daemons.pids() }).toEqual({ restart: 'failed', firstLeft: [], secondLeft: [], running: [] })
    },
    HARNESS_TIMEOUT_MS,
  )

  test(
    'a restart stopped before it launches its new daemon launches none',
    async () => {
      const { stub, layout, daemons } = setUp()
      const paseo = await startIsolatedPaseo({ layout, stubUrl: stub.url, daemons })
      const [first] = daemons.pids()
      const firstTree = first === undefined ? [] : processTreeOf(first)
      const restarting = paseo.restart().then(
        () => 'restarted',
        () => 'failed',
      )

      await daemons.stopAll()
      const restart = await restarting
      await paseo.stop()

      expect({ restart, launches: daemons.launched().length, firstLeft: leftAfterStop(firstTree), running: daemons.pids() }).toEqual({ restart: 'failed', launches: 1, firstLeft: [], running: [] })
    },
    HARNESS_TIMEOUT_MS,
  )
})

interface SpawnedTreeInput {
  daemons: DaemonProcesses
  except?: number
}

async function spawnedTree({ daemons, except }: SpawnedTreeInput): Promise<ProcessEntry[]> {
  const deadline = Date.now() + SPAWN_WAIT_MS
  while (Date.now() < deadline) {
    const [pid] = daemons.pids().filter((running) => running !== except)
    const tree = pid === undefined ? [] : processTreeOf(pid)
    if (tree.length > 1) return tree
    await sleep(5)
  }

  throw new Error(`no daemon process tree appeared, running: ${daemons.pids().join(', ') || 'none'}`)
}

function leftAfterStop(tree: ProcessEntry[]): number[] {
  return stillRunning(tree).map(({ pid }) => pid)
}
