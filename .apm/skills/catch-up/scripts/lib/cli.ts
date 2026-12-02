import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'

export const EXIT_FAILURE = 1
export const EXIT_USAGE = 2

export function fail(prog: string, message: string, code = EXIT_FAILURE): never {
  process.stderr.write(`${prog}: ${message}\n`)
  process.exit(code)
}

export function usageError(prog: string, message: string, usage: string): never {
  return fail(prog, `${message}\n${usage}`, EXIT_USAGE)
}

export function parseCli<const O extends ParseArgsOptionsConfig>(prog: string, usage: string, options: O) {
  let parsed
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      strict: true,
      options: { ...options, help: { type: 'boolean', short: 'h' } },
    })
  } catch (error) {
    return usageError(prog, (error as Error).message, usage)
  }
  if ((parsed.values as { help?: boolean }).help) {
    process.stdout.write(`${usage}\n`)
    process.exit(0)
  }
  return parsed
}
