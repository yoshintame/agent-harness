import { blocksOf, type TranscriptRecord } from './transcript.ts'

const MIN_SHARED = 2
const SEP = '|'

export interface ForkSession {
  node: { id: string; provider: 'claude' | 'codex'; start: string; created?: string }
  seq: string[]
  work: boolean[]
  text: string[]
  forkedFrom?: { id: string; ordinal: number | null }
  lineTs: string[]
}

export interface ForkEdge {
  parent: string
  child: string
  at: string
  shared: number
}

export interface Shared {
  count: number
  at: string
  lastA: number
  lastB: number
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export function textKey(text: string): string {
  return text ? Bun.hash(text).toString(36) : ''
}

export function contentKey(rec: TranscriptRecord): string {
  const content = rec.message?.content
  if (typeof content === 'string') return textKey(`t:${normalize(content)}`)
  const parts = blocksOf(rec).map((b) => {
    if (b.type === 'text') return `t:${normalize(b.text ?? '')}`
    if (b.type === 'tool_use') return `u:${b.id ?? ''}:${b.name ?? ''}`
    if (b.type === 'tool_result') return `r:${b.tool_use_id ?? ''}`
    return b.type ?? ''
  })
  return textKey(parts.join('\n'))
}

export function recordKey(ts: string, type: string, content: string): string {
  return [ts, type, content].join(SEP)
}

export function keyTs(key: string | undefined): string {
  return key === undefined ? '' : key.slice(0, key.indexOf(SEP))
}

function keyType(key: string): string {
  return key.split(SEP)[1] ?? ''
}

export function sharedPrefix(a: ForkSession, b: ForkSession): Shared {
  const inA = new Set(a.seq)
  const inB = new Set(b.seq)
  let i = 0
  let j = 0
  const out: Shared = { count: 0, at: '', lastA: -1, lastB: -1 }
  while (i < a.seq.length && j < b.seq.length) {
    const x = a.seq[i]!
    const y = b.seq[j]!
    if (x === y) {
      out.count++
      out.at = keyTs(x)
      out.lastA = i++
      out.lastB = j++
    } else if (!inB.has(x) && inA.has(y)) i++
    else if (!inA.has(y) && inB.has(x)) j++
    else break
  }
  return out
}

export function isFork(a: ForkSession, b: ForkSession, sh: Shared): boolean {
  if (sh.count >= MIN_SHARED) return true
  if (sh.count !== 1 || keyType(a.seq[sh.lastA]!) !== 'user') return false
  const key = a.text[sh.lastA]
  return !!key && key === b.text[sh.lastB]
}

function workAfter(s: ForkSession, at: string): number {
  let n = 0
  for (let i = 0; i < s.seq.length; i++) if (s.work[i] && keyTs(s.seq[i]) > at) n++
  return n
}

function components(ids: readonly string[], linked: (a: string, b: string) => boolean): string[][] {
  const left = new Set(ids)
  const out: string[][] = []
  for (const seed of ids) {
    if (!left.delete(seed)) continue
    const group = [seed]
    for (let k = 0; k < group.length; k++) {
      for (const other of [...left]) {
        if (!linked(group[k]!, other)) continue
        left.delete(other)
        group.push(other)
      }
    }
    out.push(group)
  }
  return out
}

interface Pending {
  main: string
  members: readonly string[]
}

export function claudeForks(sessions: readonly ForkSession[], warn: (message: string) => void): ForkEdge[] {
  const byId = new Map(sessions.filter((s) => s.node.provider === 'claude' && s.seq.length > 0).map((s) => [s.node.id, s]))
  const memo = new Map<string, Shared>()
  const shared = (a: string, b: string): Shared => {
    const key = a < b ? `${a} ${b}` : `${b} ${a}`
    let v = memo.get(key)
    if (v === undefined) {
      v = a < b ? sharedPrefix(byId.get(a)!, byId.get(b)!) : sharedPrefix(byId.get(b)!, byId.get(a)!)
      memo.set(key, v)
    }
    return v
  }
  const linked = (a: string, b: string): boolean => {
    const [x, y] = a < b ? [a, b] : [b, a]
    return isFork(byId.get(x)!, byId.get(y)!, shared(x, y))
  }
  const total = (id: string) => workAfter(byId.get(id)!, '')
  const edges: ForkEdge[] = []
  const reroot = (members: ReadonlySet<string>, from: string): void => {
    const path: ForkEdge[] = []
    for (let x = from; ; ) {
      const e = edges.find((f) => f.child === x && members.has(f.parent))
      if (!e) break
      path.push(e)
      x = e.parent
    }
    for (const e of path) [e.parent, e.child] = [e.child, e.parent]
  }
  const grow = (tree: readonly string[], pending: readonly Pending[], prefer: string): void => {
    const inTree = [...tree]
    const left = [...pending]
    while (left.length > 0) {
      let best: { k: number; parent: string; child: string; sh: Shared } | null = null
      for (let k = 0; k < left.length; k++) {
        const { main, members } = left[k]!
        for (const child of [main, ...members.filter((m) => m !== main)]) {
          for (const parent of inTree) {
            if (!linked(parent, child)) continue
            const sh = shared(parent, child)
            if (!best || sh.count > best.sh.count || (sh.count === best.sh.count && parent === prefer && best.parent !== prefer)) best = { k, parent, child, sh }
          }
        }
      }
      if (!best) {
        warn(`fork copies ${left.map((p) => p.main.slice(0, 8)).join(', ')} share no confirmed prefix with the rest of their family; drawn without a fork edge`)
        return
      }
      const [{ members }] = left.splice(best.k, 1) as [Pending]
      reroot(new Set(members), best.child)
      edges.push({ parent: best.parent, child: best.child, at: best.sh.at, shared: best.sh.count })
      inTree.push(...members)
    }
  }
  const mainOf = (group: string[]): string => {
    if (group.length === 1) return group[0]!
    let split: Shared = { count: Infinity, at: '', lastA: -1, lastB: -1 }
    for (const a of group) for (const b of group) if (a < b && shared(a, b).count < split.count) split = shared(a, b)
    const reach = (ids: readonly string[]) => Math.max(...ids.map((id) => workAfter(byId.get(id)!, split.at)))
    const better = (x: readonly string[], y: readonly string[]) => reach(x) - reach(y) || Math.max(...x.map(total)) - Math.max(...y.map(total))
    const parts = components(group, (a, b) => shared(a, b).count > split.count)
    if (parts.length < 2) {
      const lead = group.reduce((best, id) => (better([id], [best]) > 0 ? id : best))
      grow([lead], group.filter((id) => id !== lead).map((id) => ({ main: id, members: [id] })), lead)
      return lead
    }
    const mains = parts.map(mainOf)
    const lead = parts.reduce((best, part, i) => (better(part, parts[best]!) > 0 ? i : best), 0)
    grow(parts[lead]!, parts.flatMap((members, i) => (i === lead ? [] : [{ main: mains[i]!, members }])), mains[lead]!)
    return mains[lead]!
  }
  const ids = [...byId.keys()].sort()
  for (const family of components(ids, linked)) mainOf(family)
  return edges
}

export function codexForks(sessions: readonly ForkSession[]): ForkEdge[] {
  const byId = new Map(sessions.map((s) => [s.node.id, s]))
  const edges: ForkEdge[] = []
  for (const s of sessions) {
    const parent = s.forkedFrom && byId.get(s.forkedFrom.id)
    if (!parent || parent === s) continue
    const ordinal = s.forkedFrom!.ordinal
    const at = (ordinal !== null ? parent.lineTs[ordinal - 1] : undefined) || s.node.start || s.node.created || ''
    edges.push({ parent: parent.node.id, child: s.node.id, at, shared: ordinal ?? 0 })
  }
  return edges
}

export function forkTree(sessions: readonly ForkSession[], warn: (message: string) => void): ForkEdge[] {
  return [...claudeForks(sessions, warn), ...codexForks(sessions)].sort((a, b) => a.at.localeCompare(b.at) || a.child.localeCompare(b.child))
}
