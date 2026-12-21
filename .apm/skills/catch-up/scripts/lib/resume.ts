import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const MAX_DECODE_DEPTH = 24
const decodeCache = new Map<string, string | null>()

function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9]/g, '-')
}

function walk(dir: string, rest: string, depth: number): string | null {
  if (depth > MAX_DECODE_DEPTH) return null
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return null
  }
  for (const e of entries) {
    const s = sanitize(e)
    if (rest !== s && !rest.startsWith(s + '-')) continue
    const full = join(dir, e)
    try {
      if (!statSync(full).isDirectory()) continue
    } catch {
      continue
    }
    if (rest === s) return full
    const found = walk(full, rest.slice(s.length + 1), depth + 1)
    if (found) return found
  }
  return null
}

export function decodeSlug(slug: string, hints: Iterable<string>): string | null {
  for (const cwd of hints) {
    for (let p = cwd; p && p !== '/'; p = p.slice(0, p.lastIndexOf('/'))) {
      if (sanitize(p) === slug && existsSync(p)) return p
    }
  }
  if (!decodeCache.has(slug)) decodeCache.set(slug, slug.startsWith('-') ? walk('/', slug.slice(1), 0) : null)
  return decodeCache.get(slug)!
}

const SAFE_WORD_RE = /^[A-Za-z0-9_@%+=:,./-]+$/

export function shellQuote(p: string): string {
  return SAFE_WORD_RE.test(p) ? p : `'${p.replaceAll("'", "'\\''")}'`
}

export function fishQuote(p: string): string {
  return SAFE_WORD_RE.test(p) ? p : `'${p.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
}

export interface ResumeTarget {
  id: string
  dirs: readonly string[]
  lastCwd: string | null
  cwds: ReadonlySet<string>
}

export function resumeOf(s: ResumeTarget, quote: (p: string) => string = shellQuote): { primary: string; others: string[]; path: string | null } {
  const hints = s.lastCwd ? [s.lastCwd, ...s.cwds] : [...s.cwds]
  const decoded = s.dirs.map((slug) => ({ slug, path: decodeSlug(slug, hints) }))
  const cmd = (d: { slug: string; path: string | null }) =>
    d.path ? `cd ${quote(d.path)} && claude --resume ${s.id}` : `cd <decode ${d.slug}> && claude --resume ${s.id}`
  const ok = decoded.filter((d) => d.path)
  const last = s.lastCwd
  const best = ok.find((d) => last && (last === d.path || last.startsWith(d.path + '/'))) ?? ok[0]
  if (best) return { primary: cmd(best), others: decoded.filter((d) => d !== best).map(cmd), path: best.path }
  if (decoded.length > 0) return { primary: cmd(decoded[0]!), others: decoded.slice(1).map(cmd), path: null }
  return { primary: `(no transcript found) claude --resume ${s.id}`, others: [], path: null }
}
