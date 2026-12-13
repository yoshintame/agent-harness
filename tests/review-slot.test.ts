import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'

import { acquireSlot, getHeavyDir, openReviewPool, withReviewSlot } from '../.apm/skills/review-cycle/scripts/review-slot'
import { ReviewerExit } from '../.apm/skills/review-cycle/scripts/reviewer-exit'

const script = resolve(import.meta.dir, '..', '.apm', 'skills', 'review-cycle', 'scripts', 'review-slot.ts')
const uid = userInfo().uid

describe('review slots', () => {
  let dir: string
  let stderr: string[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'review-slot-'))
    stderr = []
    spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk))
      return true
    })
  })

  afterEach(() => {
    mock.restore()
    rmSync(dir, { recursive: true, force: true })
  })

  test('the heavy dir is HEAVY_DIR, else the shared default of heavy', () => {
    expect(getHeavyDir({ env: { HEAVY_DIR: '/x/heavy' }, uid: 501 })).toBe('/x/heavy')
    expect(getHeavyDir({ env: {}, uid: 501 })).toBe('/tmp/claude-501/heavy')
  })

  test('the review pool is created under a private heavy dir', () => {
    const heavy = join(dir, 'heavy')

    expect(openReviewPool({ env: { HEAVY_DIR: heavy }, uid })).toBe(join(heavy, 'review'))
    expect(lstatSync(heavy).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(heavy, 'review')).isDirectory()).toBe(true)
  })

  test('an existing heavy dir with a looser mode is tightened to 700', () => {
    const heavy = join(dir, 'heavy')
    mkdirSync(heavy)
    chmodSync(heavy, 0o755)

    openReviewPool({ env: { HEAVY_DIR: heavy }, uid })

    expect(lstatSync(heavy).mode & 0o777).toBe(0o700)
  })

  test.each([
    ['a symlinked heavy dir', (heavy: string) => symlinkSync(dir, heavy)],
    ['a parent writable by others', () => chmodSync(dir, 0o777)],
    ['a heavy dir checked for another user', () => undefined, uid + 1],
  ])('%s is a setup error', (_, prepare, owner = uid) => {
    const heavy = join(dir, 'heavy')
    prepare(heavy)

    const error = (() => {
      try {
        return openReviewPool({ env: { HEAVY_DIR: heavy }, uid: owner })
      } catch (caught) {
        return caught
      }
    })()

    expect(error).toBeInstanceOf(ReviewerExit)
    expect((error as ReviewerExit).code).toBe(5)
  })

  test('a missing default parent is created private and the pool works', async () => {
    const parent = join(dir, `claude-${uid}`)

    const pool = openReviewPool({ env: {}, uid, defaultRoot: dir })
    const slot = await acquireSlot({ dir: pool, slots: 1, timeoutMs: 0 })
    slot.release()

    expect(pool).toBe(join(parent, 'heavy', 'review'))
    expect(lstatSync(parent).mode & 0o777).toBe(0o700)
    expect(lstatSync(join(parent, 'heavy')).mode & 0o777).toBe(0o700)
  })

  test.each([
    ['a symlinked default parent', (parent: string) => symlinkSync(mkdtempSync(join(dir, 'target-')), parent)],
    [
      'a default parent writable by others',
      (parent: string) => {
        mkdirSync(parent)
        chmodSync(parent, 0o777)
      },
    ],
    ['a default parent checked for another user', (parent: string) => mkdirSync(parent, { mode: 0o700 }), uid + 1],
  ])('%s is still a setup error', (_, prepare, owner = uid) => {
    prepare(join(dir, `claude-${owner}`))

    const error = (() => {
      try {
        return openReviewPool({ env: {}, uid: owner, defaultRoot: dir })
      } catch (caught) {
        return caught
      }
    })()

    expect(error).toBeInstanceOf(ReviewerExit)
    expect((error as ReviewerExit).code).toBe(5)
  })

  test('an explicit heavy dir with a missing parent is a setup error and the parent is not created', () => {
    const parent = join(dir, 'missing')

    const error = (() => {
      try {
        return openReviewPool({ env: { HEAVY_DIR: join(parent, 'heavy') }, uid, defaultRoot: dir })
      } catch (caught) {
        return caught
      }
    })()

    expect(error).toBeInstanceOf(ReviewerExit)
    expect((error as ReviewerExit).code).toBe(5)
    expect(() => lstatSync(parent)).toThrow()
  })

  test('a relative heavy dir is a setup error', () => {
    expect(() => openReviewPool({ env: { HEAVY_DIR: 'heavy' }, uid })).toThrow(ReviewerExit)
  })

  test('a reviewer beyond the cap waits with one stderr line and takes the first freed slot', async () => {
    const first = await acquireSlot({ dir, slots: 2, timeoutMs: 5000, pollMs: 10 })
    const second = await acquireSlot({ dir, slots: 2, timeoutMs: 5000, pollMs: 10 })
    let third = false
    const waiting = acquireSlot({ dir, slots: 2, timeoutMs: 5000, pollMs: 10 }).then((slot) => {
      third = true
      return slot
    })

    await Bun.sleep(100)
    expect(third).toBe(false)

    first.release()
    const slot = await waiting
    second.release()
    slot.release()

    expect(stderr).toEqual(['all review slots busy (2, REVIEW_MAX_PARALLEL), waiting up to 0.08 min for a free one\n'])
  })

  test('a reviewer that never gets a slot gives up with exit 1 after its wait budget', async () => {
    const held = await acquireSlot({ dir, slots: 1, timeoutMs: 1000 })

    const error = await acquireSlot({ dir, slots: 1, timeoutMs: 50, pollMs: 10 }).catch((caught: unknown) => caught)
    held.release()

    expect(error).toBeInstanceOf(ReviewerExit)
    expect((error as ReviewerExit).code).toBe(1)
    expect((error as ReviewerExit).message.startsWith('no review slot freed')).toBe(true)
  })

  test('a review that throws frees its slot', async () => {
    const failed = await withReviewSlot({ dir, slots: 1, timeoutMs: 1000 }, () => Promise.reject(new Error('boom'))).catch(
      (error: unknown) => error,
    )

    const next = await acquireSlot({ dir, slots: 1, timeoutMs: 0 })
    next.release()

    expect((failed as Error).message).toBe('boom')
  })

  test('a slot held by a killed process is free again without waiting', async () => {
    const holder = Bun.spawn(
      [
        process.execPath,
        '-e',
        `const { acquireSlot } = await import(${JSON.stringify(script)}); await acquireSlot({ dir: ${JSON.stringify(dir)}, slots: 1, timeoutMs: 1000 }); console.log('held'); await Bun.sleep(60_000)`,
      ],
      { stdout: 'pipe', stderr: 'inherit' },
    )
    const reader = holder.stdout.getReader()
    const { value } = await reader.read()
    expect(new TextDecoder().decode(value).trim()).toBe('held')

    const blocked = await acquireSlot({ dir, slots: 1, timeoutMs: 0 }).catch((error: unknown) => error)
    expect(blocked).toBeInstanceOf(ReviewerExit)

    holder.kill('SIGKILL')
    await holder.exited

    const slot = await acquireSlot({ dir, slots: 1, timeoutMs: 0 })
    slot.release()
  }, 15_000)
})
