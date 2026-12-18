import { dlopen, FFIType } from 'bun:ffi'
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, type Stats } from 'node:fs'
import { dirname, join } from 'node:path'

import { AgentRole, textsOf } from './agent-role.ts'
import { ExitCode, ReviewerExit } from './reviewer-exit.ts'

const REVIEW_POOL = 'review'
const DEFAULT_MAX_PARALLEL = 3
const SLOT_POLL_MS = 2000
const LOCK_EX_NB = 2 | 4
const PRIVATE_MODE = 0o700
const GROUP_OTHER_WRITE = 0o022

let libc: ReturnType<typeof openLibc> | null = null

export interface ReviewSlot {
  release: () => void
}

interface ResolveSlotDirInput {
  env: Record<string, string | undefined>
  uid: number
  defaultRoot?: string
  role?: AgentRole
}

export function getHeavyDir({ env, uid, defaultRoot = '/tmp' }: ResolveSlotDirInput): string {
  return env.HEAVY_DIR || `${defaultRoot}/claude-${uid}/heavy`
}

export function openReviewPool(input: ResolveSlotDirInput): string {
  const heavyDir = getHeavyDir(input)
  const label = textsOf(input.role ?? AgentRole.Reviewer).lockDirectory
  const problem = prepareHeavyDir({ dir: heavyDir, uid: input.uid, createParent: !input.env.HEAVY_DIR })
  if (problem !== null) throw new ReviewerExit(ExitCode.SetupError, `${label} ${heavyDir} is unusable: ${problem}`)

  const pool = join(heavyDir, REVIEW_POOL)
  const poolProblem = ensureOwnDir({ dir: pool, uid: input.uid })
  if (poolProblem !== null) throw new ReviewerExit(ExitCode.SetupError, `${label} ${pool} is unusable: ${poolProblem}`)

  return pool
}

function prepareHeavyDir({ dir, uid, createParent }: { dir: string; uid: number; createParent: boolean }): string | null {
  const parent = dirname(dir)
  if (!dir.startsWith('/') || dir.endsWith('/') || /\/\.{0,2}\//.test(`${dir}/`) || parent === '/') return 'needs an absolute path without //, . and ..'

  if (createParent && readStat(parent) === null) {
    try {
      mkdirSync(parent, { mode: PRIVATE_MODE })
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) return `parent ${parent} cannot be created: ${String(error)}`
    }
  }

  const parentStat = readStat(parent)
  if (parentStat === null || !parentStat.isDirectory() || parentStat.uid !== uid) return `parent ${parent} is not a directory of the current user`
  if ((parentStat.mode & GROUP_OTHER_WRITE) !== 0) return `parent ${parent} is writable by group or others`

  const problem = ensureOwnDir({ dir, uid })
  if (problem !== null) return problem

  const stat = lstatSync(dir)
  if ((stat.mode & 0o777) !== PRIVATE_MODE) chmodSync(dir, PRIVATE_MODE)

  return null
}

function ensureOwnDir({ dir, uid }: { dir: string; uid: number }): string | null {
  if (readStat(dir) === null) {
    try {
      mkdirSync(dir, { mode: PRIVATE_MODE })
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) return `cannot be created: ${String(error)}`
    }
  }

  const stat = readStat(dir)

  return stat !== null && stat.isDirectory() && stat.uid === uid ? null : 'not a directory of the current user, or a symlink'
}

function readStat(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

export interface AcquireSlotInput {
  dir: string
  slots: number
  timeoutMs: number
  pollMs?: number
}

export async function withReviewSlot<T>(input: AcquireSlotInput, use: () => Promise<T>): Promise<T> {
  const slot = await acquireSlot(input)

  try {
    return await use()
  } finally {
    slot.release()
  }
}

export async function acquireSlot({ dir, slots, timeoutMs, pollMs = SLOT_POLL_MS }: AcquireSlotInput): Promise<ReviewSlot> {
  const deadline = Date.now() + timeoutMs
  let announced = false

  while (true) {
    const slot = tryLockSlot({ dir, slots })
    if (slot !== null) return slot

    if (Date.now() >= deadline) {
      throw new ReviewerExit(ExitCode.ReviewFailed, `no review slot freed within ${formatMinutes(timeoutMs)}: all ${slots} busy (${dir})`)
    }
    if (!announced) {
      process.stderr.write(`all review slots busy (${slots}, REVIEW_MAX_PARALLEL), waiting up to ${formatMinutes(timeoutMs)} for a free one\n`)
      announced = true
    }
    await Bun.sleep(Math.min(pollMs, Math.max(deadline - Date.now(), 0)))
  }
}

export function parseMaxParallel(value: string | undefined): number {
  if (value === undefined || value === '') return DEFAULT_MAX_PARALLEL

  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ReviewerExit(ExitCode.BadInput, `REVIEW_MAX_PARALLEL must be a positive integer: ${value}`)
  }

  return parsed
}

function tryLockSlot({ dir, slots }: { dir: string; slots: number }): ReviewSlot | null {
  for (let index = 0; index < slots; index++) {
    const slot = tryLockFile(join(dir, `slot-${index}`))
    if (slot !== null) return slot
  }

  return null
}

export function tryLockFile(path: string): ReviewSlot | null {
  const { flock } = loadLibc().symbols
  const fd = openSync(path, 'a')
  if (flock(fd, LOCK_EX_NB) === 0) return { release: () => closeSync(fd) }
  closeSync(fd)

  return null
}

function loadLibc(): ReturnType<typeof openLibc> {
  return (libc ??= openLibc())
}

function openLibc() {
  return dlopen(process.platform === 'darwin' ? 'libc.dylib' : 'libc.so.6', {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  })
}

function formatMinutes(ms: number): string {
  return `${Number((ms / 60_000).toFixed(2))} min`
}
