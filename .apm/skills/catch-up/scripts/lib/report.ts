import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function writeReport(region: string, content: string): void {
  const path = join(tmpdir(), `catch-up-${region}-${randomBytes(6).toString('hex')}.md`)
  writeFileSync(path, content, { flag: 'wx' })
  process.stdout.write(`${path}\n`)
}
