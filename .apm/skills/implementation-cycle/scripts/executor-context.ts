#!/usr/bin/env bun
import { homedir } from "node:os"
import { join } from "node:path"

const USAGE = "usage: executor-context.ts <agent-id> [--ttl <minutes>]"
const MINUTE_MS = 60_000

function fail(message: string): never {
  console.error(message)
  process.exit(2)
}

interface Usage {
  input_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
  output_tokens?: number
  cache_creation?: { ephemeral_1h_input_tokens?: number }
}

interface Entry {
  type?: string
  id?: string
  timestamp?: string
  requestRef?: string
  isApiErrorMessage?: boolean
  message?: { model?: string; usage?: Usage }
}

interface Measurement {
  usage: Usage
  sentAt: string
  fromRequest: boolean
}

function parseArgs(argv: string[]): { id: string; ttl: number | undefined } {
  let id: string | undefined
  let ttl: number | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--ttl") {
      const value = Number(argv[++i])
      if (!Number.isFinite(value) || value <= 0) fail(`--ttl ждёт положительное число минут\n${USAGE}`)
      ttl = value
    } else if (id === undefined && !arg.startsWith("-")) {
      id = arg
    } else {
      fail(USAGE)
    }
  }
  if (id === undefined) fail(USAGE)
  if (!/^[A-Za-z0-9]+$/.test(id)) fail(`некорректный agent id: ${id}`)
  return { id, ttl }
}

function findTranscript(id: string): string {
  const root = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects")
  const glob = new Bun.Glob(`*/*/subagents/agent-${id}.jsonl`)
  const matches = [...glob.scanSync({ cwd: root, absolute: true, onlyFiles: true })]
  if (matches.length === 0) fail(`транскрипт субагента ${id} не найден в ${root}`)
  if (matches.length > 1) fail(`несколько транскриптов субагента ${id}:\n${matches.join("\n")}`)
  return matches[0]
}

function parseEntries(text: string): Entry[] {
  const entries: Entry[] = []
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    if (!line) continue
    try {
      entries.push(JSON.parse(line))
    } catch {}
  }
  return entries
}

function isRealReply(entry: Entry): entry is Entry & { timestamp: string; message: { usage: Usage } } {
  return (
    entry.message?.usage !== undefined &&
    entry.timestamp !== undefined &&
    entry.isApiErrorMessage !== true &&
    entry.message.model !== "<synthetic>"
  )
}

async function lastMeasurement(path: string): Promise<Measurement> {
  const entries = parseEntries(await Bun.file(path).text())
  const requestTimes = new Map<string, string>()
  for (const entry of entries) {
    if (entry.type === "api-request" && entry.id && entry.timestamp) requestTimes.set(entry.id, entry.timestamp)
  }
  const reply = entries.findLast(isRealReply)
  if (!reply) fail(`в транскрипте нет ответов модели с usage: ${path}`)
  const requestTime = reply.requestRef ? requestTimes.get(reply.requestRef) : undefined
  return {
    usage: reply.message.usage,
    sentAt: requestTime ?? reply.timestamp,
    fromRequest: requestTime !== undefined,
  }
}

const args = parseArgs(process.argv.slice(2))
const path = findTranscript(args.id)
const { usage, sentAt, fromRequest } = await lastMeasurement(path)

const context =
  (usage.input_tokens ?? 0) +
  (usage.cache_creation_input_tokens ?? 0) +
  (usage.cache_read_input_tokens ?? 0) +
  (usage.output_tokens ?? 0)
const sentMs = Date.parse(sentAt)
if (Number.isNaN(sentMs)) fail(`некорректный timestamp ${sentAt} в ${path}`)
const ttl = args.ttl ?? ((usage.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0 ? 60 : 5)
const ageMs = Math.max(0, Date.now() - sentMs)
const cache = ageMs >= ttl * MINUTE_MS ? "cold" : "warm"
const last = `${Math.floor(ageMs / MINUTE_MS)}m${fromRequest ? "" : "(reply)"}`

console.log(`context=${context} last=${last} ttl=${ttl}m cache=${cache}`)
