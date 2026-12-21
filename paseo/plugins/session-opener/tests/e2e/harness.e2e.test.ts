import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

import { checkPreconditions, createLayout, DaemonProcesses, E2E_ENABLED, type PaseoLayout, type ProcessEntry, processTreeOf, removeLayout, sleep, startIsolatedPaseo, stillRunning } from './harness'
import { type ResponsesStub, startResponsesStub } from './responses-stub'

const HARNESS_TIMEOUT_MS = 120_000
const SPAWN_WAIT_MS = 30_000
const LINGERING_CHILD_MS = 1_500
const LAUNCHER_WITH_LINGERING_CHILD = `
my $pid = fork();
if ($pid == 0) { setpgrp(0, 0); $SIG{TERM} = 'IGNORE'; select(undef, undef, undef, ${LINGERING_CHILD_MS / 1000}); exit 0 }
sleep 60;
`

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

describe.skipIf(!E2E_ENABLED)('e2e harness: stopping a daemon whose descendants outlive it', () => {
  let leftover: ProcessEntry[] = []

  afterEach(() => {
    for (const { pid } of stillRunning(leftover)) process.kill(pid, 'SIGKILL')
    leftover = []
  })

  test('stopping all daemons after a restart already stopped the old one returns only once the descendants of that daemon are gone, even though the daemon itself has exited', async () => {
    const daemons = new DaemonProcesses()
    const daemon = daemons.spawn(() => spawn('perl', ['-e', LAUNCHER_WITH_LINGERING_CHILD], { detached: true, stdio: 'ignore' }))
    const tree = await spawnedTree({ daemons })
    leftover = tree
    const pid = daemon.pid ?? Number.NaN

    const runningBeforeStop = daemons.pids()
    const restartStop = daemons.stop(daemon)
    await once(daemon, 'exit')
    const runningWhenInterrupted = daemons.pids()
    const childAliveWhenInterrupted = stillRunning(tree).length > 0
    await daemons.stopAll()
    const leftAfterStopAll = leftAfterStop(tree)
    await restartStop

    expect({ runningBeforeStop, runningWhenInterrupted, launched: daemons.launched(), childAliveWhenInterrupted, leftAfterStopAll }).toEqual({
      runningBeforeStop: [pid],
      runningWhenInterrupted: [],
      launched: [pid],
      childAliveWhenInterrupted: true,
      leftAfterStopAll: [],
    })
  })

  test('stopping one daemon twice stops it once and both callers wait for the same stop', async () => {
    const daemons = new DaemonProcesses()
    const daemon = daemons.spawn(() => spawn('perl', ['-e', LAUNCHER_WITH_LINGERING_CHILD], { detached: true, stdio: 'ignore' }))
    const tree = await spawnedTree({ daemons })
    leftover = tree

    const first = daemons.stop(daemon)
    const second = daemons.stop(daemon)
    await second

    expect({ same: first === second, left: leftAfterStop(tree) }).toEqual({ same: true, left: [] })
  })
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
