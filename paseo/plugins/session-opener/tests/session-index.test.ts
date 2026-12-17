import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Provider } from '../shared/contracts'
import { toDirectory } from '../server/canonical-path'
import { mapConcurrently } from '../server/map-concurrently'
import { readClaudeCwd } from '../server/session-files'
import { SessionIndex, type SessionRoots } from '../server/session-index'
import { CLAUDE_ID, CODEX_ID, dir, type SessionFiles, scratchDir, sessionMeta, writeSessionRoots, writeTranscript } from './fixtures'

const scratch = scratchDir('session-opener-index-')
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

let rootCount = 0

function rootsWith(files: SessionFiles): SessionRoots {
  rootCount += 1
  return writeSessionRoots(join(scratch, `roots-${rootCount}`), files)
}

interface IndexOverInput {
  roots: SessionRoots
  clock?: { now: number }
  logs?: string[]
}

function indexOver({ roots, clock = { now: 0 }, logs = [] }: IndexOverInput): SessionIndex {
  return new SessionIndex({ roots, maxAgeMs: 1000, now: () => clock.now, log: (message) => logs.push(message) })
}

async function sessionsOn(files: SessionFiles) {
  const sessions = await indexOver({ roots: rootsWith(files) }).sessions({ fresh: true })
  return sessions.toSorted((left, right) => left.sessionId.localeCompare(right.sessionId))
}

const OTHER_ID = 'ffffffff-0000-0000-0000-000000000000'

describe('reading sessions from disk', () => {
  test('a Claude transcript gives its cwd from the first row that has one, and its last custom title', async () => {
    expect(await sessionsOn({ claude: [{ sessionId: CLAUDE_ID, cwd: '/work/repo', titles: ['Old name', 'Named'] }] })).toEqual([
      { provider: Provider.Claude, sessionId: CLAUDE_ID, title: 'Named', updatedAt: expect.any(String), cwds: [dir('/work/repo')] },
    ])
  })

  test('a Claude transcript without a custom or an AI title has no title', async () => {
    expect((await sessionsOn({ claude: [{ sessionId: CLAUDE_ID, cwd: '/work/repo' }] })).map(({ title }) => title)).toEqual([null])
  })

  test('a Claude transcript with only AI titles is titled by the last one', async () => {
    expect((await sessionsOn({ claude: [{ sessionId: CLAUDE_ID, cwd: '/work/repo', aiTitles: ['First guess', 'Группа чат: добавление участника'] }] })).map(({ title }) => title)).toEqual([
      'Группа чат: добавление участника',
    ])
  })

  test('a custom title wins over AI titles written after it', async () => {
    expect((await sessionsOn({ claude: [{ sessionId: CLAUDE_ID, cwd: '/work/repo', titles: ['Named'], aiTitles: ['Generated'] }] })).map(({ title }) => title)).toEqual(['Named'])
  })

  test('a Claude session copied into two project dirs keeps every distinct cwd', async () => {
    const [session] = await sessionsOn({
      claude: [
        { sessionId: CLAUDE_ID, cwd: '/work/a', projectDir: '-work-a' },
        { sessionId: CLAUDE_ID, cwd: '/work/b', projectDir: '-work-b' },
      ],
    })

    expect(session?.cwds.toSorted((left, right) => left.path.localeCompare(right.path))).toEqual([dir('/work/a'), dir('/work/b')])
  })

  test('a Codex rollout gets its cwd from its first line only, even when that line spans several read chunks, and its title from the session index', async () => {
    const sessions = await sessionsOn({
      codex: [
        { sessionId: CODEX_ID, firstLine: sessionMeta('/work/long', 'x'.repeat(150_000)), title: 'Guardian review' },
        { sessionId: OTHER_ID, firstLine: { type: 'session_meta', payload: {} }, laterLines: [sessionMeta('/work/late')] },
      ],
    })

    expect(sessions.map(({ provider, sessionId, title, cwds }) => ({ provider, sessionId, title, cwds }))).toEqual([
      { provider: Provider.Codex, sessionId: CODEX_ID, title: 'Guardian review', cwds: [dir('/work/long')] },
      { provider: Provider.Codex, sessionId: OTHER_ID, title: null, cwds: [] },
    ])
  })

  test('a Claude cwd behind more than the first 64 KB of rows is still found', async () => {
    const sessions = await sessionsOn({
      claude: [
        { sessionId: CLAUDE_ID, cwd: '/work/behind-one-long-row', leadingPadding: 300_000 },
        { sessionId: OTHER_ID, cwd: '/work/behind-many-rows', leadingRows: 400 },
      ],
    })

    expect(sessions.map(({ sessionId, cwds }) => ({ sessionId, cwds }))).toEqual([
      { sessionId: CLAUDE_ID, cwds: [dir('/work/behind-one-long-row')] },
      { sessionId: OTHER_ID, cwds: [dir('/work/behind-many-rows')] },
    ])
  })

  test('nothing past the byte cap is read: a cwd row cut by the cap gives no cwd', async () => {
    const file = writeTranscript(rootsWith({}), { sessionId: CLAUDE_ID, cwd: '/work/past-cap', leadingPadding: 150_000 })

    expect(await readClaudeCwd({ file, byteCap: 100_000 })).toBeNull()
    expect(await readClaudeCwd({ file, byteCap: 200_000 })).toBe('/work/past-cap')
  })

  test('empty transcripts and files not named by a session id are left out', async () => {
    const roots = rootsWith({ claude: [{ sessionId: CLAUDE_ID, cwd: '/work/repo' }] })
    writeFileSync(join(roots.claudeProjects, '-work-repo', `${OTHER_ID}.jsonl`), '')
    writeFileSync(join(roots.claudeProjects, '-work-repo', 'agent-0123abcd.jsonl'), `${JSON.stringify({ cwd: '/work/repo' })}\n`)

    expect((await indexOver({ roots }).sessions({ fresh: true })).map(({ sessionId }) => sessionId)).toEqual([CLAUDE_ID])
  })

  test('without ripgrep on PATH sessions are still indexed, untitled, and the gap is logged once', async () => {
    const roots = rootsWith({ claude: [{ sessionId: CLAUDE_ID, cwd: '/work/repo', title: 'Named' }] })
    const logs: string[] = []
    const clock = { now: 0 }
    const index = indexOver({ roots, clock, logs })
    const path = process.env.PATH
    process.env.PATH = ''
    try {
      const first = await index.sessions({ fresh: true })
      writeTranscript(roots, { sessionId: OTHER_ID, cwd: '/work/repo', title: 'Other' })
      clock.now = 5000
      await index.sessions({ fresh: true })

      expect(first.map(({ title, cwds }) => ({ title, cwds }))).toEqual([{ title: null, cwds: [dir('/work/repo')] }])
      expect(logs.filter((line) => line.includes('ripgrep'))).toEqual(['ripgrep (rg) is not on PATH: Claude session titles are not indexed'])
    } finally {
      process.env.PATH = path
    }
  })
})

describe('session index cache', () => {
  test('within its max age the index answers from memory without rescanning the disk', async () => {
    const roots = rootsWith({ claude: [{ sessionId: CLAUDE_ID, cwd: '/work/repo' }] })
    const clock = { now: 0 }
    const index = indexOver({ roots, clock })
    await index.sessions({ fresh: false })
    writeTranscript(roots, { sessionId: OTHER_ID, cwd: '/work/new' })
    clock.now = 900

    expect((await index.sessions({ fresh: true })).map(({ sessionId }) => sessionId)).toEqual([CLAUDE_ID])
  })

  test('a stale index answers a non-fresh request at once and picks up new sessions in the background', async () => {
    const roots = rootsWith({ claude: [{ sessionId: CLAUDE_ID, cwd: '/work/repo' }] })
    const clock = { now: 0 }
    const index = indexOver({ roots, clock })
    await index.sessions({ fresh: false })
    writeTranscript(roots, { sessionId: OTHER_ID, cwd: '/work/new' })
    clock.now = 5000

    const stale = await index.sessions({ fresh: false })
    const refreshed = await index.refresh()

    expect([stale.map(({ sessionId }) => sessionId), refreshed.map(({ sessionId }) => sessionId).toSorted()]).toEqual([[CLAUDE_ID], [CLAUDE_ID, OTHER_ID].toSorted()])
  })

  test('a refresh rereads only files whose size or modification time changed', async () => {
    const roots = rootsWith({ claude: [{ sessionId: CLAUDE_ID, cwd: '/work/aaaa', title: 'Before' }] })
    const untouched = writeTranscript(roots, { sessionId: OTHER_ID, cwd: '/work/bbbb', projectDir: '-work-shared' })
    const fixedTime = new Date('2026-12-01T00:00:00.000Z')
    utimesSync(untouched, fixedTime, fixedTime)
    const clock = { now: 0 }
    const index = indexOver({ roots, clock })
    await index.sessions({ fresh: true })

    writeTranscript(roots, { sessionId: OTHER_ID, cwd: '/work/cccc', projectDir: '-work-shared' })
    utimesSync(untouched, fixedTime, fixedTime)
    writeTranscript(roots, { sessionId: CLAUDE_ID, cwd: '/work/aaaa', titles: ['Before', 'After'] })
    clock.now = 5000
    const sessions = await index.sessions({ fresh: true })

    expect(sessions.map(({ sessionId, title, cwds }) => ({ sessionId, title, cwds })).toSorted((left, right) => left.sessionId.localeCompare(right.sessionId))).toEqual([
      { sessionId: CLAUDE_ID, title: 'After', cwds: [dir('/work/aaaa')] },
      { sessionId: OTHER_ID, title: null, cwds: [dir('/work/bbbb')] },
    ])
  })

  test('a refresh picks up AI and custom titles appended to a known transcript', async () => {
    const roots = rootsWith({ claude: [{ sessionId: CLAUDE_ID, cwd: '/work/aaaa' }] })
    const clock = { now: 0 }
    const index = indexOver({ roots, clock })
    const titlesNow = async () => (await index.sessions({ fresh: true })).map(({ title }) => title)
    const untitled = await titlesNow()

    writeTranscript(roots, { sessionId: CLAUDE_ID, cwd: '/work/aaaa', aiTitles: ['Generated'] })
    clock.now = 5000
    const generated = await titlesNow()

    writeTranscript(roots, { sessionId: CLAUDE_ID, cwd: '/work/aaaa', titles: ['Named'], aiTitles: ['Generated', 'Generated again'] })
    clock.now = 10_000
    const named = await titlesNow()

    expect([untitled, generated, named]).toEqual([[null], ['Generated'], ['Named']])
  })

  test('find matches the provider and the session id in any case', async () => {
    const index = indexOver({ roots: rootsWith({ claude: [{ sessionId: CLAUDE_ID, cwd: '/work/repo' }], codex: [{ sessionId: CODEX_ID, firstLine: sessionMeta('/work/codex') }] }) })

    expect([
      (await index.find({ provider: Provider.Claude, sessionId: CLAUDE_ID.toUpperCase() }))?.cwds,
      await index.find({ provider: Provider.Codex, sessionId: CLAUDE_ID }),
      (await index.find({ provider: Provider.Codex, sessionId: CODEX_ID }))?.cwds,
    ]).toEqual([[dir('/work/repo')], null, [dir('/work/codex')]])
  })

  test('concurrent refreshes share one disk scan', async () => {
    const logs: string[] = []
    const index = indexOver({ roots: rootsWith({ claude: [{ sessionId: CLAUDE_ID, cwd: '/work/repo' }] }), logs })
    const [first, second] = await Promise.all([index.refresh(), index.refresh()])

    expect({ same: first === second, scans: logs.filter((line) => line.startsWith('session index:')).length }).toEqual({ same: true, scans: 1 })
  })
})

describe('mapConcurrently', () => {
  test('never runs more than the limit at once and keeps results in input order', async () => {
    let running = 0
    let peak = 0
    const results = await mapConcurrently({
      items: [5, 1, 4, 2, 3, 0, 6],
      limit: 3,
      map: async (delay) => {
        running += 1
        peak = Math.max(peak, running)
        await Bun.sleep(delay)
        running -= 1
        return delay * 10
      },
    })

    expect({ peak, results }).toEqual({ peak: 3, results: [50, 10, 40, 20, 30, 0, 60] })
  })
})

describe('toDirectory', () => {
  test('a symlinked or slash-ended path has the canonical form of its real directory', () => {
    const real = join(scratch, 'real')
    const link = join(scratch, 'link')
    mkdirSync(real)
    symlinkSync(real, link)
    const canonical = toDirectory(real).canonical

    expect([toDirectory(link), toDirectory(`${real}/`)]).toEqual([
      { path: link, canonical },
      { path: `${real}/`, canonical },
    ])
  })
})
