import { createLimiter } from './limit.ts'

export interface GitResult {
  code: number
  out: string
}

const GIT_CONCURRENCY = 12
const GLOBAL_ARGS = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotePath=false']
const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }

const limit = createLimiter(GIT_CONCURRENCY)

export function runGit(cwd: string, args: readonly string[], stdin?: string): Promise<GitResult> {
  return limit(async () => {
    const proc = Bun.spawn(['git', ...GLOBAL_ARGS, '-C', cwd, ...args], {
      env: gitEnv,
      stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    return { code: await proc.exited, out }
  })
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(cwd, args)
  return res.code === 0 ? res.out.trimEnd() : ''
}

export function nonEmptyLines(text: string): string[] {
  return text.split('\n').filter((line) => line.length > 0)
}

export function nulFields(text: string): string[] {
  return text.split('\0').filter((field) => field.length > 0)
}
