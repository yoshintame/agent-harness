#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const HOME = process.env.HOME || homedir()
const PROJECTS = join(HOME, ".claude", "projects")
const HANDOFF_ROOTS = [join(HOME, ".agents", "handoffs"), join(HOME, ".claude", "handoffs")]
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
const PATH_RE = new RegExp(`^([^/]+)/(${UUID})(\\.jsonl$|/)`)
const ID_RE = new RegExp(`(?:(claude|codex):)?(${UUID})`, "g")
const EXCERPT = 600
const CORE_PATH_HITS = 3
const PROBE_COMMANDS = new Set([
  "session-status", "catch-up", "find-session", "state-reconstruction", "context", "cost", "usage",
  "status", "help", "rename", "rename-session", "btw", "compact", "model", "config", "mcp", "exit",
])
const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "NotebookEdit"])
const READ_TOOLS = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead"])
const PATH_FIELDS = ["file_path", "notebook_path", "path", "pattern", "glob", "command"]
const IGNORED_USER_PREFIXES = [
  "<task-notification>", "<system-reminder>", "<local-command-", "<bash-input>", "<bash-stdout>",
  "<bash-stderr>", "Caveat:", "<user-prompt-submit-hook>",
]
const CREATE_RE = /(checkout\s+-[bB]\b|switch\s+(-[cC]\b|--create\b)|branch\s+-[mM]\b|worktree\s+add\b[^;&|\n]*\s-[bB]\b|wt\s+switch\b[^;&|\n]*(\s-c\b|--create\b))/

type Status = "🔴" | "🟡" | "🟢" | "none" | "?"
type Counts = { edits: number; writes: number; reads: number; bash: number; other: number; text: number; sub: number }
type BranchEv = { kind: "create" | "command" | "commit" | "inBranch" | "mention" | "output"; ts: string; note?: string }
type Hit = { counts: Counts; first: string; last: string; seen: Set<string>; branch: Map<string, BranchEv[]>; matched: Set<string>; pathHits: number }
type Meta = {
  id: string
  dirs: string[]
  title: string | null
  status: Status
  first: string
  touched: string
  lastWork: string
  probe: { name: string; ts: string } | null
  lastUserTs: string
  lastAsstTs: string
  lastAsstText: string
  interruptedAfter: boolean
  lastCwd: string | null
  cwds: Set<string>
  branchSwitches: Map<string, { from: string | null; ts: string }>
  exists: boolean
}
type Handoff = {
  path: string
  name: string
  status: string
  createdBy: { kind: string; id: string } | null
  createdAt: string
  consumedBy: { kind: string; id: string }[]
  consumedAt: string[]
  text: string
}

function usage(msg?: string): never {
  if (msg) process.stderr.write(`session-region: ${msg}\n`)
  process.stderr.write(
    "Usage: session-region.ts <substring>… [--branch <name>]… [--exclude <uuid>]… [--limit N]\n",
  )
  process.exit(2)
}

function parseArgs(argv: string[]) {
  const subs: string[] = []
  const branches: string[] = []
  const exclude = new Set<string>()
  let limit = 40
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined]
    const value = () => inline ?? argv[++i] ?? usage(`${flag} needs a value`)
    if (flag === "--branch") branches.push(value())
    else if (flag === "--exclude") exclude.add(value().toLowerCase())
    else if (flag === "--limit") {
      limit = Number(value())
      if (!Number.isInteger(limit) || limit <= 0) usage("--limit must be a positive integer")
    } else if (flag === "-h" || flag === "--help") usage()
    else if (a.startsWith("--")) usage(`unknown flag ${a}`)
    else subs.push(a)
  }
  if (subs.length === 0 && branches.length === 0) usage("need at least one substring or --branch")
  return { subs, branches, exclude, limit }
}

const args = parseArgs(process.argv.slice(2))
const subsLower = args.subs.map((s) => s.toLowerCase())
const branchTokens = new Map(
  args.branches.map((b) => [b, [...new Set([b.toLowerCase(), b.replaceAll("/", "-").toLowerCase()])]] as const),
)

function emptyCounts(): Counts {
  return { edits: 0, writes: 0, reads: 0, bash: 0, other: 0, text: 0, sub: 0 }
}

function hitsSubs(lower: string): boolean {
  return subsLower.some((s) => lower.includes(s))
}

function matchedSubs(lower: string): string[] {
  return args.subs.filter((_, i) => lower.includes(subsLower[i]!))
}

function pathish(input: any): string {
  if (!input || typeof input !== "object") return ""
  return PATH_FIELDS.map((k) => (typeof input[k] === "string" ? input[k] : "")).join("\n").toLowerCase()
}

function branchesIn(lower: string): string[] {
  const out: string[] = []
  for (const [b, toks] of branchTokens) if (toks.some((t) => lower.includes(t))) out.push(b)
  return out
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((c: any) => (c?.type === "text" && typeof c.text === "string" ? c.text : "")).join("\n")
}

function toolResultText(block: any): string {
  const c = block?.content
  if (typeof c === "string") return c
  if (Array.isArray(c)) return c.map((x: any) => (typeof x?.text === "string" ? x.text : "")).join("\n")
  return ""
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function isCreateCommand(cmd: string, b: string): boolean {
  const toks = branchTokens.get(b)!
  for (const part of cmd.split(/[;&|\n]/)) {
    const lower = part.toLowerCase()
    if (!toks.some((t) => lower.includes(t))) continue
    if (CREATE_RE.test(part)) return true
  }
  return false
}

type UserKind = { kind: "text"; text: string } | { kind: "command"; name: string; text: string } | { kind: "interrupt" } | { kind: "ignore" }

function classifyUser(rec: any): UserKind {
  if (rec.isMeta || rec.isCompactSummary || rec.isVisibleInTranscriptOnly) return { kind: "ignore" }
  const content = rec.message?.content
  if (Array.isArray(content) && content.some((c: any) => c?.type === "tool_result")) return { kind: "ignore" }
  const text = textOf(content).trim()
  if (!text) return { kind: "ignore" }
  if (text.startsWith("[Request interrupted")) return { kind: "interrupt" }
  if (text.startsWith("<command-")) {
    const name = text.match(/<command-name>\/?([^<]+)<\/command-name>/)?.[1]?.trim() ?? ""
    return { kind: "command", name: name.split(":").pop() ?? name, text }
  }
  if (IGNORED_USER_PREFIXES.some((p) => text.startsWith(p))) return { kind: "ignore" }
  return { kind: "text", text }
}

async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buf = ""
  for await (const chunk of stream) {
    buf += decoder.decode(chunk, { stream: true })
    let nl = buf.indexOf("\n")
    while (nl >= 0) {
      yield buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      nl = buf.indexOf("\n")
    }
  }
  buf += decoder.decode()
  if (buf) yield buf
}

function skipByHead(line: string): boolean {
  return line.startsWith('{"type":"') && !line.startsWith('{"type":"user"') && !line.startsWith('{"type":"assistant"')
}

const hits = new Map<string, Hit>()

function hitOf(id: string): Hit {
  let h = hits.get(id)
  if (!h) {
    h = { counts: emptyCounts(), first: "", last: "", seen: new Set(), branch: new Map(), matched: new Set(), pathHits: 0 }
    hits.set(id, h)
  }
  return h
}

function stamp(h: Hit, ts: string) {
  if (!ts) return
  if (!h.first || ts < h.first) h.first = ts
  if (ts > h.last) h.last = ts
}

function addBranch(h: Hit, b: string, ev: BranchEv) {
  const list = h.branch.get(b) ?? []
  list.push(ev)
  h.branch.set(b, list)
}

function scanRecord(id: string, isSub: boolean, rec: any) {
  const h = hitOf(id)
  const key = rec.uuid ?? `${rec.timestamp}|${JSON.stringify(rec.message ?? "").length}`
  if (h.seen.has(key)) return
  h.seen.add(key)
  const ts: string = rec.timestamp ?? ""
  let regionHit = false
  const bump = (k: keyof Counts, lower: string) => {
    const m = matchedSubs(lower)
    if (m.length === 0) return
    for (const x of m) h.matched.add(x)
    h.counts[k]++
    if (isSub) h.counts.sub++
    regionHit = true
  }
  if (!isSub && typeof rec.gitBranch === "string" && branchTokens.has(rec.gitBranch)) {
    addBranch(h, rec.gitBranch, { kind: "inBranch", ts })
  }
  if (!isSub && typeof rec.cwd === "string") {
    for (const b of branchesIn(rec.cwd.toLowerCase())) {
      if (rec.gitBranch !== b) addBranch(h, b, { kind: "inBranch", ts, note: "worktree path" })
    }
  }
  const content = rec.message?.content
  if (rec.type === "assistant" && Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === "tool_use") {
        const raw = JSON.stringify(block.input ?? {})
        const lower = raw.toLowerCase()
        const name = String(block.name ?? "")
        if (EDIT_TOOLS.has(name)) bump("edits", lower)
        else if (name === "Write") bump("writes", lower)
        else if (READ_TOOLS.has(name)) bump("reads", lower)
        else if (name === "Bash") bump("bash", lower)
        else bump("other", lower)
        if (hitsSubs(pathish(block.input))) h.pathHits++
        for (const b of branchesIn(lower)) {
          const cmd = typeof block.input?.command === "string" ? block.input.command : ""
          addBranch(h, b, { kind: cmd && isCreateCommand(cmd, b) ? "create" : "command", ts })
        }
      } else if (block?.type === "text" && typeof block.text === "string") {
        const lower = block.text.toLowerCase()
        bump("text", lower)
        for (const b of branchesIn(lower)) addBranch(h, b, { kind: "mention", ts })
      }
    }
  } else if (rec.type === "user") {
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type !== "tool_result") continue
        const out = toolResultText(block)
        const lower = out.toLowerCase()
        for (const b of branchesIn(lower)) {
          const esc = escapeRe(b)
          if (new RegExp(`\\[${esc} [0-9a-f]{7,}\\]`).test(out)) addBranch(h, b, { kind: "commit", ts })
          else if (new RegExp(`Switched to a new branch '${esc}'`).test(out)) addBranch(h, b, { kind: "create", ts })
          else addBranch(h, b, { kind: "output", ts })
        }
      }
    }
    const u = classifyUser(rec)
    if (u.kind === "text" || u.kind === "command") {
      const lower = u.text.toLowerCase()
      bump("text", lower)
      for (const b of branchesIn(lower)) addBranch(h, b, { kind: "mention", ts })
    }
  }
  if (regionHit) stamp(h, ts)
}

async function phaseOne(): Promise<void> {
  const patterns = [...new Set([...args.subs, ...[...branchTokens.values()].flat()])]
  const proc = Bun.spawn(
    [
      "rg", "-i", "-F", "--no-heading", "--with-filename", "--null", "--no-line-number",
      "--no-ignore", "--hidden", "--no-messages", "--glob", "*.jsonl",
      ...patterns.flatMap((p) => ["-e", p]), PROJECTS,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  const prefix = PROJECTS + "/"
  for await (const line of lines(proc.stdout)) {
    const nul = line.indexOf("\0")
    if (nul < 0) continue
    const path = line.slice(0, nul)
    if (!path.startsWith(prefix)) continue
    const m = path.slice(prefix.length).match(PATH_RE)
    if (!m) continue
    const id = m[2]!
    if (args.exclude.has(id)) continue
    const body = line.slice(nul + 1)
    if (skipByHead(body)) continue
    let rec: any
    try {
      rec = JSON.parse(body)
    } catch {
      continue
    }
    if (rec.type !== "user" && rec.type !== "assistant") continue
    scanRecord(id, m[3] === "/", rec)
  }
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
  if (code === 2) process.stderr.write(`session-region: rg reported errors: ${err.slice(0, 500)}\n`)
  else if (code !== 0 && code !== 1) {
    process.stderr.write(`session-region: rg exited ${code}: ${err.slice(0, 500)}\n`)
    process.exit(1)
  }
}

let projectDirs: string[] | null = null

function dirsOf(id: string): string[] {
  projectDirs ??= existsSync(PROJECTS) ? readdirSync(PROJECTS).sort() : []
  return projectDirs.filter((d) => existsSync(join(PROJECTS, d, `${id}.jsonl`)))
}

function statusOf(title: string | null): Status {
  if (!title) return "none"
  for (const s of ["🔴", "🟡", "🟢"] as const) if (title.startsWith(s)) return s
  return "none"
}

function readMeta(id: string): Meta {
  const dirs = dirsOf(id)
  const meta: Meta = {
    id, dirs, title: null, status: "none", first: "", touched: "", lastWork: "", probe: null,
    lastUserTs: "", lastAsstTs: "", lastAsstText: "", interruptedAfter: false, lastCwd: null,
    cwds: new Set(), branchSwitches: new Map(), exists: dirs.length > 0,
  }
  if (dirs.length === 0) return meta
  const file = dirs
    .map((d) => join(PROJECTS, d, `${id}.jsonl`))
    .sort((a, b) => statSync(b).size - statSync(a).size)[0]!
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch (e) {
    process.stderr.write(`session-region: cannot read ${file}: ${(e as Error).message}\n`)
    return meta
  }
  let seg: "work" | "probe" = "work"
  let probeName = ""
  let prevBranch: string | null = null
  let start = 0
  while (start < text.length) {
    let end = text.indexOf("\n", start)
    if (end < 0) end = text.length
    const line = text.slice(start, end)
    start = end + 1
    if (!line) continue
    if (line.startsWith('{"type":"custom-title"')) {
      try {
        const t = JSON.parse(line).customTitle
        if (typeof t === "string" && t) meta.title = t
      } catch {}
      continue
    }
    if (skipByHead(line)) continue
    let rec: any
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    if (rec.type === "custom-title" && typeof rec.customTitle === "string" && rec.customTitle) {
      meta.title = rec.customTitle
      continue
    }
    if (rec.type !== "user" && rec.type !== "assistant") continue
    const ts: string = rec.timestamp ?? ""
    if (ts) {
      if (!meta.first || ts < meta.first) meta.first = ts
      if (ts > meta.touched) meta.touched = ts
    }
    if (rec.isSidechain) continue
    if (typeof rec.cwd === "string") {
      meta.lastCwd = rec.cwd
      meta.cwds.add(rec.cwd)
    }
    if (typeof rec.gitBranch === "string" && rec.gitBranch !== prevBranch) {
      if (branchTokens.has(rec.gitBranch) && !meta.branchSwitches.has(rec.gitBranch)) {
        meta.branchSwitches.set(rec.gitBranch, { from: prevBranch, ts })
      }
      prevBranch = rec.gitBranch
    }
    if (rec.type === "user") {
      const u = classifyUser(rec)
      if (u.kind === "text") {
        seg = "work"
        meta.lastUserTs = ts
        meta.interruptedAfter = false
      } else if (u.kind === "command") {
        seg = PROBE_COMMANDS.has(u.name) ? "probe" : "work"
        probeName = u.name
        if (seg === "work") {
          meta.lastUserTs = ts
          meta.interruptedAfter = false
        }
      } else if (u.kind === "interrupt" && seg === "work") {
        meta.interruptedAfter = true
      }
    } else if (seg === "work" && rec.message?.model !== "<synthetic>") {
      const t = textOf(rec.message?.content).trim()
      if (t) {
        meta.lastAsstTs = ts
        meta.lastAsstText = t
        meta.interruptedAfter = false
      }
    }
    if (!ts) continue
    if (seg === "work") meta.lastWork = ts
    else meta.probe = { name: probeName, ts }
  }
  if (meta.probe && meta.probe.ts <= meta.lastWork) meta.probe = null
  if (!meta.lastWork) meta.lastWork = meta.touched
  meta.status = statusOf(meta.title)
  return meta
}

function readHandoffs(): Handoff[] {
  const out: Handoff[] = []
  const seen = new Set<string>()
  for (const root of HANDOFF_ROOTS) {
    if (!existsSync(root)) continue
    for (const rel of new Bun.Glob("**/*.md").scanSync({ cwd: root, dot: true })) {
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
        text = readFileSync(path, "utf8")
      } catch (e) {
        process.stderr.write(`session-region: cannot read ${path}: ${(e as Error).message}\n`)
        continue
      }
      const fm = text.match(/^---\n([\s\S]*?)\n---/)
      const kv: Record<string, string> = {}
      if (fm) {
        for (const l of fm[1]!.split("\n")) {
          const m = l.match(/^([a-z_]+):\s*(.*)$/)
          if (m) kv[m[1]!] = m[2]!.trim()
        }
      }
      const ids = (s: string | undefined) =>
        [...(s ?? "").matchAll(ID_RE)].map((m) => ({ kind: m[1] ?? "claude", id: m[2]!.toLowerCase() }))
      out.push({
        path,
        name: rel.split("/").pop()!,
        status: kv.status ?? (fm ? "no-status" : "no-frontmatter"),
        createdBy: ids(kv.created_by)[0] ?? null,
        createdAt: kv.created_at ?? "",
        consumedBy: ids(kv.consumed_by),
        consumedAt: (kv.consumed_at ?? "").replace(/^\[|\]$/g, "").split(",").map((s) => s.trim()).filter(Boolean),
        text: text.toLowerCase(),
      })
    }
  }
  return out
}

function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9]/g, "-")
}

const decodeCache = new Map<string, string | null>()

function decodeSlug(slug: string, hints: Iterable<string>): string | null {
  for (const cwd of hints) {
    let p = cwd
    while (p && p !== "/") {
      if (sanitize(p) === slug && existsSync(p)) return p
      p = p.slice(0, p.lastIndexOf("/"))
    }
  }
  if (decodeCache.has(slug)) return decodeCache.get(slug)!
  const walk = (dir: string, rest: string, depth: number): string | null => {
    if (depth > 24) return null
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return null
    }
    for (const e of entries) {
      const s = sanitize(e)
      if (rest !== s && !rest.startsWith(s + "-")) continue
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
  const found = slug.startsWith("-") ? walk("/", slug.slice(1), 0) : null
  decodeCache.set(slug, found)
  return found
}

function resumeOf(meta: Meta): { primary: string; others: string[] } {
  const hints = meta.lastCwd ? [meta.lastCwd, ...meta.cwds] : [...meta.cwds]
  const decoded = meta.dirs.map((d) => ({ slug: d, path: decodeSlug(d, hints) }))
  const ok = decoded.filter((d) => d.path)
  const last = meta.lastCwd
  const best =
    ok.find((d) => last && (last === d.path || last.startsWith(d.path + "/"))) ?? ok[0]
  const cmd = (d: { slug: string; path: string | null }) =>
    d.path ? `cd ${shellQuote(d.path)} && claude --resume ${meta.id}` : `cd <decode ${d.slug}> && claude --resume ${meta.id}`
  if (!best) {
    return decoded.length
      ? { primary: cmd(decoded[0]!), others: decoded.slice(1).map(cmd) }
      : { primary: `(no transcript found) claude --resume ${meta.id}`, others: [] }
  }
  return { primary: cmd(best), others: decoded.filter((d) => d !== best).map(cmd) }
}

function shellQuote(p: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(p) ? p : `'${p.replaceAll("'", "'\\''")}'`
}

function short(ts: string): string {
  return ts ? ts.slice(0, 16).replace("T", " ") : "-"
}

function cell(s: string): string {
  return s.replaceAll("|", "\\|").replaceAll("\n", " ")
}

function speakerOf(m: Meta): string {
  if (!m.lastUserTs && !m.lastAsstTs) return "-"
  if (m.lastUserTs > m.lastAsstTs) return "user (no reply: interrupted mid-turn)"
  return m.interruptedAfter ? "assistant (then interrupted by user)" : "assistant (waiting on the user)"
}

await phaseOne()

const strongBranch = (evs: BranchEv[]) => evs.some((e) => e.kind !== "output")
const needDistinct = Math.min(2, args.subs.length)
const isCore = (h: Hit) =>
  [...h.branch.values()].some(strongBranch) ||
  (h.last !== "" && (h.matched.size >= needDistinct || h.pathHits >= CORE_PATH_HITS))
const regionIds = [...hits.entries()].filter(([, h]) => isCore(h)).map(([id]) => id)
const peripheralIds = [...hits.entries()].filter(([, h]) => h.last && !isCore(h)).map(([id]) => id)

const metas = new Map<string, Meta>()
const metaOf = (id: string): Meta => {
  let m = metas.get(id)
  if (!m) {
    m = readMeta(id)
    metas.set(id, m)
  }
  return m
}
for (const id of regionIds) metaOf(id)

const regionSet = new Set(regionIds)
const handoffs = readHandoffs()
const byCreator = new Map<string, Handoff[]>()
const byConsumer = new Map<string, Handoff[]>()
for (const h of handoffs) {
  if (h.createdBy) byCreator.set(h.createdBy.id, [...(byCreator.get(h.createdBy.id) ?? []), h])
  for (const c of h.consumedBy) byConsumer.set(c.id, [...(byConsumer.get(c.id) ?? []), h])
}
const regionHandoffs = handoffs.filter(
  (h) =>
    matchedSubs(h.text).length >= Math.max(1, needDistinct) ||
    branchesIn(h.text).length > 0 ||
    (h.createdBy && regionSet.has(h.createdBy.id)) ||
    h.consumedBy.some((c) => regionSet.has(c.id)),
)

const chainOf = new Map<Handoff, number>()
const chains: Handoff[][] = []
for (const seed of regionHandoffs) {
  if (chainOf.has(seed)) continue
  const idx = chains.length
  const comp: Handoff[] = []
  const queue = [seed]
  while (queue.length) {
    const h = queue.pop()!
    const prior = chainOf.get(h)
    if (prior === idx) continue
    if (prior !== undefined) {
      for (const x of chains[prior]!) {
        chainOf.set(x, idx)
        comp.push(x)
      }
      chains[prior] = []
      continue
    }
    chainOf.set(h, idx)
    comp.push(h)
    for (const c of h.consumedBy) queue.push(...(byCreator.get(c.id) ?? []))
    if (h.createdBy) queue.push(...(byConsumer.get(h.createdBy.id) ?? []))
  }
  chains.push(comp)
}

type Chain = { handoffs: Handoff[]; leaves: { id: string; kind: string }[]; openHandoffs: Handoff[]; open: boolean }
const chainList: Chain[] = []
for (const comp of chains) {
  if (comp.length === 0) continue
  comp.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name))
  const creators = new Set(comp.filter((h) => h.status !== "cancelled").map((h) => h.createdBy?.id).filter(Boolean))
  const leaves = new Map<string, { id: string; kind: string }>()
  for (const h of comp) for (const c of h.consumedBy) if (!creators.has(c.id)) leaves.set(c.id, c)
  for (const h of comp) {
    for (const s of [h.createdBy, ...h.consumedBy]) if (s && s.kind === "claude") metaOf(s.id)
  }
  const openHandoffs = comp.filter((h) => h.status === "open")
  const leafOpen = [...leaves.values()].some((l) => l.kind !== "claude" || metas.get(l.id)?.status !== "🟢")
  chainList.push({ handoffs: comp, leaves: [...leaves.values()], openHandoffs, open: leafOpen || openHandoffs.length > 0 })
}
chainList.sort((a, b) => Number(b.open) - Number(a.open) || (b.handoffs.at(-1)!.createdAt).localeCompare(a.handoffs.at(-1)!.createdAt))

let out = ""
const subsShown = [...args.subs, ...args.branches.map((b) => `--branch ${b}`)].join(", ")
out += `# Session region: ${subsShown}\n`
out += `generated: ${new Date().toISOString()} · times UTC · excluded: ${[...args.exclude].join(", ") || "none"}\n`
out += "`last work` ignores trailing probe turns (/session-status, /catch-up, /rename …); `touched` is the last record of any kind.\n\n"

out += "## 1. Sessions\n"
out += `core = matched ≥${needDistinct} distinct substrings, ≥${CORE_PATH_HITS} hits in paths/commands/patterns, or works in a --branch; the rest is listed under "Peripheral".\n\n`
const sorted = regionIds
  .map((id) => metas.get(id)!)
  .sort((a, b) => b.lastWork.localeCompare(a.lastWork))
if (sorted.length === 0) out += "(none)\n"
else {
  out += "| session | title | status | jsonl dirs | first | last work | touched | edits/writes/reads/bash/other/text (sub) | matched | last speaker |\n"
  out += "|---|---|---|---|---|---|---|---|---|---|\n"
  for (const m of sorted.slice(0, args.limit)) {
    const c = hits.get(m.id)!.counts
    const touched = m.probe ? `${short(m.touched)} (/${m.probe.name})` : short(m.touched)
    out += `| ${m.id} | ${cell(m.title ?? "")} | ${m.status} | ${cell(m.dirs.join("<br>") || "(missing)")} | ${short(m.first)} | ${short(m.lastWork)} | ${touched} | ${c.edits}/${c.writes}/${c.reads}/${c.bash}/${c.other}/${c.text} (${c.sub}) | ${cell([...hits.get(m.id)!.matched].join(", "))}${hits.get(m.id)!.pathHits ? ` · path ${hits.get(m.id)!.pathHits}` : ""} | ${speakerOf(m)} |\n`
  }
  if (sorted.length > args.limit) out += `… and ${sorted.length - args.limit} more (raise --limit)\n`
}
out += "\n"
const peripheral = peripheralIds
  .map((id) => ({ id, h: hits.get(id)! }))
  .sort((a, b) => b.h.last.localeCompare(a.h.last))
if (peripheral.length) {
  out += `### Peripheral (${peripheral.length}: one substring, few path hits — likely incidental)\n`
  for (const { id, h } of peripheral.slice(0, args.limit)) {
    const c = h.counts
    out += `- ${id} · last hit ${short(h.last)} · ${[...h.matched].join(", ")} · ${c.edits}/${c.writes}/${c.reads}/${c.bash}/${c.other}/${c.text}\n`
  }
  if (peripheral.length > args.limit) out += `… and ${peripheral.length - args.limit} more (raise --limit)\n`
  out += "\n"
}

const sessLabel = (s: { id: string; kind: string } | null): string => {
  if (!s) return "(unknown creator)"
  const excluded = args.exclude.has(s.id) ? " [excluded]" : ""
  if (s.kind !== "claude") return `${s.kind}:${s.id.slice(0, 8)} (status ?)`
  const m = metas.get(s.id)
  if (!m || !m.exists) return `${s.id.slice(0, 8)} (no transcript)${excluded}`
  return `${s.id.slice(0, 8)} ${m.status}${m.title ? ` «${m.title.replace(/^(🔴|🟡|🟢)\s*/, "")}»` : ""}${excluded}`
}

out += "## 2. Handoff chains\n"
if (chainList.length === 0) out += "(none)\n"
chainList.forEach((ch, i) => {
  out += `### Chain ${i + 1} — ${ch.open ? "OPEN" : "closed"}\n`
  for (const h of ch.handoffs) {
    const consumers = h.consumedBy.length ? h.consumedBy.map(sessLabel).join(", ") : "(nobody)"
    out += `- ${sessLabel(h.createdBy)} → \`${h.name}\` (${h.status}, ${short(h.createdAt)}) → ${consumers}\n`
    out += `  - ${h.path}\n`
  }
  const why: string[] = []
  for (const l of ch.leaves) {
    const m = metas.get(l.id)
    if (l.kind !== "claude" || m?.status !== "🟢") why.push(`last link ${sessLabel(l)}`)
  }
  for (const h of ch.openHandoffs) why.push(`handoff \`${h.name}\` still open`)
  if (why.length) out += `- OPEN because: ${why.join("; ")}\n`
})
out += "\n"

out += "## 3. Branch owners\n"
if (args.branches.length === 0) out += "(no --branch given)\n"
for (const b of args.branches) {
  out += `### \`${b}\`\n`
  type Row = { id: string; evs: BranchEv[]; first: string; last: string; strongLast: string; switchFrom?: { from: string | null; ts: string } }
  const rows: Row[] = []
  for (const [id, h] of hits) {
    const evs = h.branch.get(b)
    if (!evs?.length) continue
    const tss = evs.map((e) => e.ts).filter(Boolean).sort()
    const meta = metaOf(id)
    const cutoff = meta.probe ? meta.lastWork : "\uffff"
    const strong = evs
      .filter((e) => (e.kind === "create" || e.kind === "commit" || e.kind === "inBranch") && e.ts && e.ts <= cutoff)
      .map((e) => e.ts)
      .sort()
    rows.push({ id, evs, first: tss[0] ?? "", last: tss.at(-1) ?? "", strongLast: strong.at(-1) ?? "", switchFrom: metas.get(id)?.branchSwitches.get(b) })
  }
  if (rows.length === 0) {
    out += "(no session mentions it)\n"
    continue
  }
  const earliest = (r: Row, kind: BranchEv["kind"]) => r.evs.filter((e) => e.kind === kind).map((e) => e.ts).sort()[0] ?? ""
  const pick = (cands: { r: Row; ts: string }[]) => cands.filter((c) => c.ts).sort((x, y) => x.ts.localeCompare(y.ts))[0]
  const creator =
    (() => {
      const c = pick(rows.map((r) => ({ r, ts: earliest(r, "create") })))
      return c && { ...c, why: "explicit create/rename command" }
    })() ??
    (() => {
      const c = pick(rows.filter((r) => r.switchFrom?.from).map((r) => ({ r, ts: r.switchFrom!.ts })))
      return c && { ...c, why: `HEAD switched into it from \`${c.r.switchFrom!.from}\`` }
    })() ??
    (() => {
      const c = pick(rows.map((r) => ({ r, ts: earliest(r, "inBranch") })))
      return c && { ...c, why: "earliest session working in it" }
    })() ??
    (() => {
      const c = pick(rows.map((r) => ({ r, ts: r.first })))
      return c && { ...c, why: "earliest mention only (weak)" }
    })()
  const lastToucher = [...rows].sort((x, y) => (y.strongLast || "").localeCompare(x.strongLast || ""))[0]
  if (creator) out += `- created by: ${sessLabel({ id: creator.r.id, kind: "claude" })} at ${short(creator.ts)} — ${creator.why}\n`
  if (lastToucher?.strongLast) out += `- touched last: ${sessLabel({ id: lastToucher.id, kind: "claude" })} at ${short(lastToucher.strongLast)} (probe turns ignored)\n`
  out += "\n| session | title | create | in-branch records | commits | commands | mentions | output-only | first | last |\n|---|---|---|---|---|---|---|---|---|---|\n"
  rows.sort((x, y) => y.last.localeCompare(x.last))
  for (const r of rows) {
    const n = (k: BranchEv["kind"]) => r.evs.filter((e) => e.kind === k).length
    const m = metas.get(r.id)!
    out += `| ${r.id} | ${cell(m.title ?? m.status)} | ${n("create")} | ${n("inBranch")} | ${n("commit")} | ${n("command")} | ${n("mention")} | ${n("output")} | ${short(r.first)} | ${short(r.last)} |\n`
  }
  out += "\n"
}

out += "## 4. Unfinished\n"
const branchOwned = new Map<string, string[]>()
for (const b of args.branches) {
  for (const [id, h] of hits) {
    const evs = h.branch.get(b)
    if (evs && evs.some((e) => e.kind === "create" || e.kind === "inBranch" || e.kind === "commit")) {
      branchOwned.set(id, [...(branchOwned.get(id) ?? []), b])
    }
  }
}
const continuationNote = new Map<string, string[]>()
const chainIds = new Set<string>()
for (const ch of chainList) {
  for (const h of ch.handoffs) {
    if (h.createdBy?.kind === "claude") chainIds.add(h.createdBy.id)
    for (const c of h.consumedBy) if (c.kind === "claude") chainIds.add(c.id)
    if (!h.createdBy) continue
    const cont = h.consumedBy.filter((c) => c.kind !== "claude" || metas.get(c.id)?.status !== "🟢")
    if (cont.length || h.status === "open") {
      const notes = continuationNote.get(h.createdBy.id) ?? []
      notes.push(h.status === "open" ? `handoff \`${h.name}\` still open` : `continued by ${cont.map(sessLabel).join(", ")} via \`${h.name}\``)
      continuationNote.set(h.createdBy.id, notes)
    }
  }
}
const unfinished = [...new Set([...regionIds, ...chainIds])]
  .filter((id) => !args.exclude.has(id))
  .map((id) => metaOf(id))
  .filter((m) => m.exists && (m.status !== "🟢" || continuationNote.has(m.id)))
const rank: Record<Status, number> = { "🔴": 0, "🟡": 1, "?": 2, none: 3, "🟢": 4 }
unfinished.sort((a, b) => rank[a.status] - rank[b.status] || b.lastWork.localeCompare(a.lastWork))
if (unfinished.length === 0) out += "(none)\n"
for (const m of unfinished.slice(0, args.limit)) {
  out += `### ${m.title ?? `${m.status} (untitled)`} — ${m.id}\n`
  out += `- last work: ${short(m.lastWork)}${m.probe ? ` · touched: ${short(m.touched)} (/${m.probe.name})` : ""} · last speaker: ${speakerOf(m)}\n`
  if (!regionSet.has(m.id)) out += "- in region only through a handoff chain\n"
  const ends = chainList.flatMap((ch, i) => (ch.open && ch.leaves.some((l) => l.id === m.id) ? [`Chain ${i + 1}`] : []))
  if (ends.length) out += `- last link of OPEN ${ends.join(", ")}\n`
  const owned = branchOwned.get(m.id)
  if (owned) out += `- worked in branch: ${owned.map((b) => `\`${b}\``).join(", ")}\n`
  const consumed = byConsumer.get(m.id)?.filter((h) => chainOf.has(h)) ?? []
  if (consumed.length) out += `- picked up: ${consumed.map((h) => `\`${h.name}\` from ${sessLabel(h.createdBy)}`).join(", ")}\n`
  for (const n of continuationNote.get(m.id) ?? []) out += `- ${n}\n`
  const r = resumeOf(m)
  out += `- resume: \`${r.primary}\`\n`
  for (const o of r.others) out += `  - also: \`${o}\`\n`
  if (m.lastAsstText) {
    const t = m.lastAsstText.length > EXCERPT ? "…" + m.lastAsstText.slice(-EXCERPT) : m.lastAsstText
    out += t.split("\n").map((l) => `> ${l}`).join("\n") + "\n"
  }
  out += "\n"
}
if (unfinished.length > args.limit) out += `… and ${unfinished.length - args.limit} more (raise --limit)\n`

process.stdout.write(out)
