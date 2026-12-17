import { spawn } from 'node:child_process'
import { open, readFile } from 'node:fs/promises'

import { chunk } from 'es-toolkit'
import { match } from 'ts-pattern'
import { z } from 'zod'

export const HEAD_BYTE_CAP = 8 * 1024 * 1024
const FIRST_CHUNK = 64 * 1024
const TITLE_MARKS = ['"type":"custom-title"', '"type":"ai-title"']
const CWD_MARK = Buffer.from('"cwd"')
const NEWLINE = 0x0a
const NUL = '\0'
const RG_FILES_PER_RUN = 400
const RG_MAX_COLUMNS = 16 * 1024

const claudeRowSchema = z.object({ cwd: z.string().min(1) })
const codexRowSchema = z.object({ payload: z.object({ cwd: z.string().min(1) }) })
const titleRowSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('custom-title'), customTitle: z.string().min(1) }),
  z.object({ type: z.literal('ai-title'), aiTitle: z.string().min(1) }),
])
const codexIndexRowSchema = z.object({ id: z.string(), thread_name: z.string().min(1) })

export interface HeadReadInput {
  file: string
  byteCap?: number
}

export async function readClaudeCwd({ file, byteCap = HEAD_BYTE_CAP }: HeadReadInput): Promise<string | null> {
  return readFirstCwd({ file, byteCap, rowLimit: Number.POSITIVE_INFINITY, cwdOfRow: (row) => claudeRowSchema.safeParse(row).data?.cwd ?? null })
}

export async function readCodexCwd({ file, byteCap = HEAD_BYTE_CAP }: HeadReadInput): Promise<string | null> {
  return readFirstCwd({ file, byteCap, rowLimit: 1, cwdOfRow: (row) => codexRowSchema.safeParse(row).data?.payload.cwd ?? null })
}

interface ReadFirstCwdInput {
  file: string
  byteCap: number
  rowLimit: number
  cwdOfRow: (row: unknown) => string | null
}

async function readFirstCwd({ file, byteCap, rowLimit, cwdOfRow }: ReadFirstCwdInput): Promise<string | null> {
  let rows = 0
  for await (const line of headLines({ file, byteCap })) {
    rows += 1
    const cwd = line.includes(CWD_MARK) ? cwdOfRow(parsedOrNull(line.toString('utf8'))) : null
    if (cwd !== null) return cwd
    if (rows >= rowLimit) return null
  }

  return null
}

interface HeadLinesInput {
  file: string
  byteCap: number
}

async function* headLines({ file, byteCap }: HeadLinesInput): AsyncGenerator<Buffer> {
  const handle = await open(file, 'r').catch(() => null)
  if (handle === null) return

  try {
    let pending = Buffer.alloc(0)
    for (let start = 0, size = FIRST_CHUNK; start < byteCap; start += size, size *= 2) {
      const block = Buffer.alloc(Math.min(size, byteCap - start))
      const { bytesRead } = await handle.read(block, 0, block.length, start)
      if (bytesRead === 0) {
        if (pending.length > 0) yield pending
        return
      }
      const joined = Buffer.concat([pending, block.subarray(0, bytesRead)])
      let from = 0
      for (let end = joined.indexOf(NEWLINE); end !== -1; end = joined.indexOf(NEWLINE, from)) {
        yield joined.subarray(from, end)
        from = end + 1
      }
      pending = joined.subarray(from)
      if (bytesRead < block.length) {
        if (pending.length > 0) yield pending
        return
      }
    }
  } finally {
    await handle.close()
  }
}

export type ClaudeTitleSource = { kind: 'root'; root: string } | { kind: 'files'; files: string[] }

export async function readClaudeTitles(source: ClaudeTitleSource): Promise<Map<string, string> | null> {
  const customTitles = new Map<string, string>()
  const aiTitles = new Map<string, string>()
  const runs = source.kind === 'root' ? [{ options: ['--max-depth', '2', '--glob', '*.jsonl'], paths: [source.root] }] : chunk(source.files, RG_FILES_PER_RUN).map((paths) => ({ options: [], paths }))

  for (const run of runs) {
    const output = await runRipgrep(run)
    if (output === null) return null
    for (const line of output.split('\n')) {
      const separator = line.indexOf(NUL)
      if (separator === -1) continue
      const file = line.slice(0, separator)
      match(titleRowSchema.safeParse(parsedOrNull(line.slice(separator + 1))).data)
        .with({ type: 'custom-title' }, ({ customTitle }) => customTitles.set(file, customTitle))
        .with({ type: 'ai-title' }, ({ aiTitle }) => aiTitles.set(file, aiTitle))
        .with(undefined, () => undefined)
        .exhaustive()
    }
  }

  return new Map([...aiTitles, ...customTitles])
}

interface RipgrepRun {
  options: string[]
  paths: string[]
}

function runRipgrep({ options, paths }: RipgrepRun): Promise<string | null> {
  const args = ['--no-heading', '--with-filename', '--no-line-number', '--null', '--no-messages', '--max-columns', String(RG_MAX_COLUMNS), ...options, '--fixed-strings', ...TITLE_MARKS.flatMap((mark) => ['-e', mark]), '--', ...paths]

  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    const search = spawn('rg', args, { stdio: ['ignore', 'pipe', 'ignore'] })
    search.stdout.on('data', (data: Buffer) => chunks.push(data))
    search.on('error', () => resolve(null))
    search.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

export async function readCodexTitles(file: string): Promise<Map<string, string>> {
  const titlesById = new Map<string, string>()
  const text = await readFile(file, 'utf8').catch(() => '')

  for (const line of text.split('\n')) {
    const row = codexIndexRowSchema.safeParse(parsedOrNull(line)).data
    if (row !== undefined) titlesById.set(row.id, row.thread_name)
  }

  return titlesById
}

function parsedOrNull(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
