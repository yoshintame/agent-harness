import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const PERSONAL_DIR = join(homedir(), '.config/agent-harness/projects')

export interface PersonalFile {
  source: string
  text: string
  rules: Record<string, unknown>
}

export class Refusal extends Error {}

export function* findPersonalFiles(git: (...args: string[]) => string, onMissing?: (source: string) => void): Generator<PersonalFile> {
  if (!existsSync(PERSONAL_DIR)) return
  const urls = git('config', '--get-regexp', '^remote\\..*\\.url$').split('\n').map((line) => toRepoPath(line.split(' ')[1] ?? ''))

  for (const name of readdirSync(PERSONAL_DIR).filter((entry) => entry.endsWith('.toml')).sort()) {
    const source = join(PERSONAL_DIR, name)
    if (!statSync(source, { throwIfNoEntry: false })) {
      onMissing?.(source)
      continue
    }
    const text = readFileSync(source, 'utf8')
    const rules = parseToml(text, source)
    if (typeof rules.remote !== 'string') throw new Refusal(`${source}: remote must be a pattern such as github.com/owner/*`)
    const pattern = new Bun.Glob(toRepoPath(rules.remote))
    if (urls.some((url) => pattern.match(url))) yield { source, text, rules }
  }
}

export function parseToml(text: string, source: string): Record<string, unknown> {
  try {
    return Bun.TOML.parse(text) as Record<string, unknown>
  } catch (error) {
    throw new Refusal(`${source}: invalid TOML: ${(error as Error).message.split('\n')[0]}`)
  }
}

function toRepoPath(url: string): string {
  return url.replace(/^\w+:\/\//, '').replace(/^[^@/]+@/, '').replace(':', '/').replace(/\.git$/, '')
}
