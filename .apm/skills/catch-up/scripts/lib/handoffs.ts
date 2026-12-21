import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

export interface SessionRef {
  kind: string
  id: string
}

export interface Handoff {
  path: string
  name: string
  status: string
  createdBy: SessionRef
  createdAt: string
  consumedBy: SessionRef[]
  consumedAt: (string | null)[]
  heading: string
  text: string
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const REF_RE = new RegExp(`(?:(claude|codex):)?(${UUID})`, 'g')
const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---/
const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:$|[T ])/
const OPEN_STATUS = 'open'
const CANCELLED_STATUS = 'cancelled'

function refsIn(value: string | undefined): SessionRef[] {
  return [...(value ?? '').matchAll(REF_RE)].map((m) => ({ kind: m[1] ?? 'claude', id: m[2]!.toLowerCase() }))
}

function listItems(value: string | undefined): string[] {
  return (value ?? '')
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((item) => item.trim().replace(/^["']|["']$/g, ''))
}

function consumedTimes(kv: Record<string, string>): (string | null)[] {
  const by = listItems(kv['consumed_by'])
  const at = listItems(kv['consumed_at'])
  const refs = by.map(refsIn)
  const aligned = by.length === at.length && refs.every((r) => r.length <= 1)
  return refs.flatMap((r, i) => r.map(() => (aligned ? dateOrNull(at[i]) : null)))
}

function dateOrNull(value: string | undefined): string | null {
  return value !== undefined && DATE_RE.test(value) && Number.isFinite(Date.parse(value)) ? value : null
}

function frontmatter(text: string): Record<string, string> | null {
  const fm = text.match(FRONTMATTER_RE)
  if (!fm) return null
  const kv: Record<string, string> = {}
  for (const line of fm[1]!.split('\n')) {
    const m = line.match(/^([a-z_]+):\s*(.*)$/)
    if (m) kv[m[1]!] = m[2]!.trim()
  }
  return kv
}

export function parseHandoff(path: string, name: string, text: string): Handoff | null {
  const kv = frontmatter(text)
  const createdBy = refsIn(kv?.['created_by'])[0]
  if (!kv || !createdBy) return null
  return {
    path,
    name,
    status: kv['status'] ?? 'no-status',
    createdBy,
    createdAt: kv['created_at'] ?? '',
    consumedBy: refsIn(kv['consumed_by']),
    consumedAt: consumedTimes(kv),
    heading: text.replace(FRONTMATTER_RE, '').match(/^# (.*)$/m)?.[1]?.trim() ?? '',
    text: text.toLowerCase(),
  }
}

export function readHandoffs(roots: readonly string[], warn: (message: string) => void): Handoff[] {
  const out: Handoff[] = []
  const seen = new Set<string>()
  for (const root of roots) {
    if (!existsSync(root)) continue
    for (const rel of new Bun.Glob('**/*.md').scanSync({ cwd: root, dot: true })) {
      const path = join(root, rel)
      let real: string
      try {
        real = realpathSync(path)
      } catch {
        continue
      }
      if (seen.has(real)) continue
      seen.add(real)
      let text: string
      try {
        text = readFileSync(path, 'utf8')
      } catch (e) {
        warn(`cannot read ${path}: ${(e as Error).message}`)
        continue
      }
      const handoff = parseHandoff(path, rel.split('/').pop()!, text)
      if (handoff) out.push(handoff)
    }
  }
  return out
}

export function isOpenHandoff(h: Handoff): boolean {
  return h.status === OPEN_STATUS
}

export function isCancelledHandoff(h: Handoff): boolean {
  return h.status === CANCELLED_STATUS
}

export function handoffsBySession(all: readonly Handoff[]): Map<string, Handoff[]> {
  const out = new Map<string, Handoff[]>()
  for (const h of all) {
    for (const id of new Set([h.createdBy, ...h.consumedBy].map((r) => r.id))) out.set(id, [...(out.get(id) ?? []), h])
  }
  return out
}

export function handoffChains(all: readonly Handoff[], seeds: readonly Handoff[]): Handoff[][] {
  const byCreator = Map.groupBy(all, (h) => h.createdBy.id)
  const byConsumer = new Map<string, Handoff[]>()
  for (const h of all) for (const c of h.consumedBy) byConsumer.set(c.id, [...(byConsumer.get(c.id) ?? []), h])
  const neighbours = (h: Handoff) => [
    ...h.consumedBy.flatMap((c) => byCreator.get(c.id) ?? []),
    ...(byConsumer.get(h.createdBy.id) ?? []),
  ]
  const visited = new Set<Handoff>()
  const chains: Handoff[][] = []
  for (const seed of seeds) {
    if (visited.has(seed)) continue
    visited.add(seed)
    const chain: Handoff[] = []
    const queue = [seed]
    for (let h = queue.shift(); h !== undefined; h = queue.shift()) {
      chain.push(h)
      for (const n of neighbours(h)) {
        if (visited.has(n)) continue
        visited.add(n)
        queue.push(n)
      }
    }
    chains.push(chain.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name)))
  }
  return chains
}
