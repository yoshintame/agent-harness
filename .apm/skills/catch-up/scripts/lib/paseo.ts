import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

type Json = Record<string, unknown>

const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

export function paseoSessionIds(agent: unknown): string[] {
  if (!isRecord(agent)) return []
  const persistence = isRecord(agent.persistence) ? agent.persistence : {}
  const runtime = isRecord(agent.runtimeInfo) ? agent.runtimeInfo : {}
  const ids = [persistence.nativeHandle, runtime.sessionId, persistence.sessionId, agent.sessionId, agent.providerSessionId].map(str)
  return [...new Set(ids.filter((x): x is string => x !== undefined))]
}

function jsonFiles(dir: string): string[] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.flatMap((e) => {
    const path = join(dir, e.name)
    if (e.isDirectory()) return jsonFiles(path)
    return e.isFile() && e.name.endsWith('.json') ? [path] : []
  })
}

export function paseoTitles(root: string): Map<string, string> {
  const best = new Map<string, { title: string; updated: string }>()
  for (const path of jsonFiles(root)) {
    let agent: unknown
    try {
      agent = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      continue
    }
    if (!isRecord(agent)) continue
    const title = str(agent.title)
    if (!title) continue
    const updated = str(agent.updatedAt) ?? ''
    for (const id of paseoSessionIds(agent)) {
      const prev = best.get(id)
      if (!prev || updated > prev.updated) best.set(id, { title, updated })
    }
  }
  return new Map([...best].map(([id, v]) => [id, v.title]))
}
