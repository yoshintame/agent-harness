import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import { match } from 'ts-pattern'

import { Provider } from '../shared/contracts'
import { toDirectory } from './canonical-path'
import { mapConcurrently } from './map-concurrently'
import { readClaudeCwd, readClaudeTitles, readCodexCwd, readCodexTitles } from './session-files'
import type { ProviderSession } from './session-target'

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const CLAUDE_TRANSCRIPT = new RegExp(`^(${UUID})\\.jsonl$`)
const CODEX_ROLLOUT = new RegExp(`^rollout-.+-(${UUID})\\.jsonl$`)
const STATS_AT_ONCE = 64
const READS_AT_ONCE = 32

export interface SessionRoots {
  claudeProjects: string
  codexHome: string
}

export function defaultSessionRoots(env: NodeJS.ProcessEnv): SessionRoots {
  return {
    claudeProjects: join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects'),
    codexHome: env.CODEX_HOME || join(homedir(), '.codex'),
  }
}

export interface SessionIndexOptions {
  roots: SessionRoots
  maxAgeMs: number
  now: () => number
  log: (message: string) => void
}

export interface SessionsRequest {
  fresh: boolean
}

export interface SessionKey {
  provider: Provider
  sessionId: string
}

export class SessionIndex {
  private factsByFile = new Map<string, FileFacts>()
  private snapshot: ProviderSession[] | null = null
  private builtAt = 0
  private building: Promise<ProviderSession[]> | null = null
  private titlesMissingReported = false

  public constructor(private readonly options: SessionIndexOptions) {}

  public async sessions({ fresh }: SessionsRequest): Promise<ProviderSession[]> {
    const stale = this.options.now() - this.builtAt > this.options.maxAgeMs
    if (this.snapshot === null) return this.refresh()
    if (!stale) return this.snapshot
    if (fresh) return this.refresh()
    this.refresh().catch((error: unknown) => this.options.log(`session index refresh failed: ${String(error)}`))

    return this.snapshot
  }

  public async find({ provider, sessionId }: SessionKey): Promise<ProviderSession | null> {
    const wanted = sessionId.toLowerCase()
    const sessions = await this.sessions({ fresh: true })

    return sessions.find((session) => session.provider === provider && session.sessionId.toLowerCase() === wanted) ?? null
  }

  public refresh(): Promise<ProviderSession[]> {
    this.building ??= this.rebuild().finally(() => {
      this.building = null
    })

    return this.building
  }

  private async rebuild(): Promise<ProviderSession[]> {
    const startedAt = this.options.now()
    const { roots } = this.options
    const [files, codexTitlesById] = await Promise.all([listSessionFiles(roots), readCodexTitles(join(roots.codexHome, 'session_index.jsonl'))])
    const changed = files.filter(({ file, stamp }) => this.factsByFile.get(file)?.stamp !== stamp)
    const [titles, cwds] = await Promise.all([
      this.readTitlesOf(changed),
      mapConcurrently({ items: changed, limit: READS_AT_ONCE, map: (file) => readCwdOf(file) }),
    ])

    const factsByFile = new Map<string, FileFacts>()
    for (const file of files) factsByFile.set(file.file, this.factsByFile.get(file.file) ?? emptyFacts())
    changed.forEach((file, index) => factsByFile.set(file.file, { stamp: file.stamp, cwd: cwds[index] ?? null, title: titles?.get(file.file) ?? null }))
    this.factsByFile = factsByFile
    this.snapshot = assembleSessions({ files, factsByFile, codexTitlesById })
    this.builtAt = startedAt
    this.options.log(`session index: ${this.snapshot.length} sessions from ${files.length} files, ${changed.length} read in ${this.options.now() - startedAt} ms`)

    return this.snapshot
  }

  private async readTitlesOf(changed: SessionFile[]): Promise<Map<string, string> | null> {
    const claudeFiles = changed.filter(({ provider }) => provider === Provider.Claude).map(({ file }) => file)
    if (claudeFiles.length === 0) return new Map()

    const cold = this.factsByFile.size === 0
    const titles = await readClaudeTitles(cold ? { kind: 'root', root: this.options.roots.claudeProjects } : { kind: 'files', files: claudeFiles })
    if (titles === null && !this.titlesMissingReported) {
      this.titlesMissingReported = true
      this.options.log('ripgrep (rg) is not on PATH: Claude session titles are not indexed')
    }

    return titles
  }
}

interface SessionFile {
  provider: Provider
  sessionId: string
  file: string
  stamp: string
  modifiedAt: string
}

interface FileFacts {
  stamp: string
  cwd: string | null
  title: string | null
}

function emptyFacts(): FileFacts {
  return { stamp: '', cwd: null, title: null }
}

async function listSessionFiles({ claudeProjects, codexHome }: SessionRoots): Promise<SessionFile[]> {
  const claudeRoot = resolve(claudeProjects)
  const projectDirs = await readdirOrEmpty(claudeRoot)
  const claudeCandidates = (
    await mapConcurrently({
      items: projectDirs,
      limit: STATS_AT_ONCE,
      map: async (project) =>
        (await readdirOrEmpty(join(claudeRoot, project))).flatMap((name) => {
          const sessionId = name.match(CLAUDE_TRANSCRIPT)?.[1]
          return sessionId ? [{ provider: Provider.Claude, sessionId, file: join(claudeRoot, project, name) }] : []
        }),
    })
  ).flat()
  const codexRoot = join(resolve(codexHome), 'sessions')
  const codexCandidates = (await readdirOrEmpty(codexRoot, true)).flatMap((relative) => {
    const sessionId = basename(relative).match(CODEX_ROLLOUT)?.[1]
    return sessionId ? [{ provider: Provider.Codex, sessionId, file: join(codexRoot, relative) }] : []
  })

  const stamped = await mapConcurrently({
    items: [...claudeCandidates, ...codexCandidates],
    limit: STATS_AT_ONCE,
    map: async (candidate): Promise<SessionFile | null> => {
      const info = await stat(candidate.file).catch(() => null)
      if (info === null || info.size === 0) return null
      return { ...candidate, stamp: `${info.mtimeMs}:${info.size}`, modifiedAt: info.mtime.toISOString() }
    },
  })

  return stamped.filter((file) => file !== null)
}

async function readdirOrEmpty(dir: string, recursive = false): Promise<string[]> {
  return readdir(dir, { recursive }).catch(() => [])
}

function readCwdOf({ provider, file }: SessionFile): Promise<string | null> {
  return match(provider)
    .with(Provider.Claude, () => readClaudeCwd({ file }))
    .with(Provider.Codex, () => readCodexCwd({ file }))
    .exhaustive()
}

interface AssembleSessionsInput {
  files: SessionFile[]
  factsByFile: Map<string, FileFacts>
  codexTitlesById: Map<string, string>
}

function assembleSessions({ files, factsByFile, codexTitlesById }: AssembleSessionsInput): ProviderSession[] {
  const filesBySession = new Map<string, SessionFile[]>()
  for (const file of files) {
    const key = `${file.provider}:${file.sessionId}`
    filesBySession.set(key, [...(filesBySession.get(key) ?? []), file])
  }

  return [...filesBySession.values()].flatMap((group): ProviderSession[] => {
    const newestFirst = group.toSorted((left, right) => right.modifiedAt.localeCompare(left.modifiedAt))
    const [newest] = newestFirst
    if (newest === undefined) return []
    const facts = newestFirst.map(({ file }) => factsByFile.get(file) ?? emptyFacts())
    const cwds = [...new Set(facts.flatMap(({ cwd }) => (cwd === null ? [] : [cwd])))]
    const fileTitle = facts.find(({ title }) => title !== null)?.title ?? null
    const indexTitle = newest.provider === Provider.Codex ? (codexTitlesById.get(newest.sessionId) ?? null) : null

    return [
      {
        provider: newest.provider,
        sessionId: newest.sessionId,
        title: fileTitle ?? indexTitle,
        updatedAt: newest.modifiedAt,
        cwds: cwds.map(toDirectory),
      },
    ]
  })
}
