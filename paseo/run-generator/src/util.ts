import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'

import { z } from 'zod'

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

interface ParseJsonInput<T> {
  text: string
  schema: z.ZodType<T>
  label: string
}

export function parseJson<T>({ text, schema, label }: ParseJsonInput<T>): Parsed<T> {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (error) {
    return { ok: false, error: `${label} is not valid JSON: ${messageOf(error)}` }
  }
  const parsed = schema.safeParse(json)
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: `${label} is invalid: ${z.prettifyError(parsed.error)}` }
}

export const JsonObjectSchema = z.record(z.string(), z.unknown())

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function realpathOr(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/

export function shellWord(value: string): string {
  return SAFE_WORD.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`
}

interface MatchesGlobInput {
  pattern: string
  name: string
}

export function matchesGlob({ pattern, name }: MatchesGlobInput): boolean {
  const regex = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`)
  return regex.test(name)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
