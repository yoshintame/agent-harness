import type { PluginServerContext } from '@getpaseo/plugin/server'

import { withDaemonConnection } from './server/daemon-import'
import { SessionOpener } from './server/opener'
import { paseoPortOf } from './server/paseo-directory'
import { defaultSessionRoots, SessionIndex } from './server/session-index'
import { importRpc, placementsRpc, searchRpc, unarchiveRpc } from './shared/contracts'

const INDEX_MAX_AGE_MS = 15_000
const DIRECTORY_MAX_AGE_MS = 3_000
const IMPORT_DEADLINE_MS = 22_000

export default function contribute(server: PluginServerContext) {
  const index = new SessionIndex({ roots: defaultSessionRoots(process.env), maxAgeMs: INDEX_MAX_AGE_MS, now: Date.now, log: (message) => console.log(message) })
  const opener = new SessionOpener({ sessions: index, connectDaemon: withDaemonConnection, directoryMaxAgeMs: DIRECTORY_MAX_AGE_MS, importDeadlineMs: IMPORT_DEADLINE_MS, now: Date.now })
  index.refresh().catch((error: unknown) => console.error('session index build failed', error))

  server.handle(searchRpc, ({ query }, { paseo }) => opener.search({ query, port: paseoPortOf(paseo) }))
  server.handle(placementsRpc, (key, { paseo }) => opener.placements({ ...key, port: paseoPortOf(paseo) }))
  server.handle(importRpc, (request, { paseo }) => opener.import({ ...request, port: paseoPortOf(paseo) }))
  server.handle(unarchiveRpc, ({ agentId }, { paseo }) => opener.unarchive({ agentId, port: paseoPortOf(paseo) }))

  return () => {}
}
