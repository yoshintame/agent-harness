import { fail } from './cli.ts'

const RG_ENV_PREFIX = 'RIPGREP_'

function rgEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith(RG_ENV_PREFIX)) env[k] = v
  return env
}

export function spawnRg(prog: string, flags: readonly string[], patterns: readonly string[], roots: readonly string[]) {
  const args = ['rg', '--no-config', ...flags, ...patterns.flatMap((p) => ['-e', p]), '--', ...roots]
  try {
    return Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe', env: rgEnv() })
  } catch {
    return fail(prog, 'ripgrep (rg) is required')
  }
}
