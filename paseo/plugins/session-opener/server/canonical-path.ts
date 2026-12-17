import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'

import type { Directory } from './session-target'

const canonicalByPath = new Map<string, string>()

export function toDirectory(path: string): Directory {
  return { path, canonical: canonicalPathOf(path) }
}

function canonicalPathOf(path: string): string {
  const known = canonicalByPath.get(path)
  if (known !== undefined) return known

  const canonical = realPathOrResolved(path)
  canonicalByPath.set(path, canonical)

  return canonical
}

function realPathOrResolved(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}
