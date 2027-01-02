import type { PluginServerContext } from '@getpaseo/plugin/server'
import { z } from 'zod'

import { withDaemonConnection } from './server/daemon-import'
import { directoryPortOf } from './server/directory-recovery'
import { nodeGit } from './server/git'
import { SessionOpener } from './server/opener'
import { paseoPortOf } from './server/paseo-directory'
import { defaultSessionRoots, SessionIndex } from './server/session-index'
import { markTemporaryTitle } from './server/temporary-title'
import { importRpc, placementsRpc, searchRpc, unarchivePlanRpc, unarchiveRpc } from './shared/contracts'

const INDEX_MAX_AGE_MS = 15_000
const DIRECTORY_MAX_AGE_MS = 3_000
const IMPORT_DEADLINE_MS = 22_000

export default function contribute(server: PluginServerContext) {
  const indexMaxAgeMs = msFromEnv(process.env.SESSION_OPENER_INDEX_MAX_AGE_MS, INDEX_MAX_AGE_MS)
  const directoryMaxAgeMs = msFromEnv(process.env.SESSION_OPENER_DIRECTORY_MAX_AGE_MS, DIRECTORY_MAX_AGE_MS)
  const index = new SessionIndex({ roots: defaultSessionRoots(process.env), maxAgeMs: indexMaxAgeMs, now: Date.now, log: (message) => console.log(message) })
  const opener = new SessionOpener({ sessions: index, connectDaemon: withDaemonConnection, directories: directoryPortOf(nodeGit), directoryMaxAgeMs, importDeadlineMs: IMPORT_DEADLINE_MS, now: Date.now })
  index.refresh().catch((error: unknown) => console.error('session index build failed', error))

  server.handle(searchRpc, ({ query }, { paseo }) => opener.search({ query, port: paseoPortOf(paseo) }))
  server.handle(placementsRpc, (key, { paseo }) => opener.placements({ ...key, port: paseoPortOf(paseo) }))
  server.handle(importRpc, (request, { paseo }) => opener.import({ ...request, port: paseoPortOf(paseo) }))
  server.handle(unarchivePlanRpc, ({ agentId }, { paseo }) => opener.unarchivePlan({ agentId, port: paseoPortOf(paseo) }))
  server.handle(unarchiveRpc, ({ agentId }, { paseo }) => opener.unarchive({ agentId, port: paseoPortOf(paseo) }))

  server.addHook('workspace.create.before', markTemporaryTitle)

  return () => {}
}

function msFromEnv(value: string | undefined, fallback: number): number {
  return z.coerce.number().int().nonnegative().catch(fallback).parse(value ?? fallback)
}
