import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentText, BuildError, orchestratorText, subagents } from '../scripts/build-agents'

const root = realpathSync(join(import.meta.dir, '..'))
const read = (path: string) => readFileSync(join(root, path), 'utf8')
const layers = (...names: string[]) => names.map((name) => read(`shared/prompts/${name}.md`).trim())
const patch = `--- a/claude-code/system-prompt.md
+++ b/claude-code/system-prompt.md
@@ -1,3 +1,2 @@
 FIRST
-DROPPED
 LAST
`

let vendor: string

beforeEach(() => {
  vendor = mkdtempSync(join(tmpdir(), 'build-agents-test-'))
  mkdirSync(join(vendor, 'claude-code'))
  writeFileSync(join(vendor, 'claude-code/VERSION'), 'claude-code 1.2.3\n')
  writeFileSync(join(vendor, 'claude-code/system-prompt.md'), 'FIRST\nDROPPED\nLAST\n')
  writeFileSync(join(vendor, 'system-prompt.patch'), patch)
})

afterEach(() => rmSync(vendor, { recursive: true, force: true }))

test('both clients read the common rules file itself as their global instructions', () => {
  expect(realpathSync(join(root, 'codex/instructions/AGENTS.md'))).toBe(join(root, 'shared/prompts/common.md'))
  expect(read('nix/home/claude/default.nix')).toContain('"~/.claude/CLAUDE.md" = harness "shared/prompts/common.md"')
})

test.each([
  ['general-purpose', ['roles/executor', 'env/claude-executor']],
  ['lean', ['roles/executor', 'env/claude-executor']],
  ['reviewer', ['roles/reviewer']],
])('the committed %s agent is its frontmatter and layers %j, as the build writes it', (name, names) => {
  const file = read(`claude/agents/${name}.md`)
  expect(file.slice(file.indexOf('\n---\n') + 5)).toBe(`\n${layers(...names).join('\n\n')}\n`)
  expect(file).toBe(agentText(subagents.find((agent) => agent.name === name)!))
})

test('the orchestrator prompt is the patched system prompt, the main role and the Claude rules, without the common rules', () => {
  const [, body] = orchestratorText(vendor).split('<!-- agent-harness:orchestrator -->\n\n')
  expect(body).toBe(['FIRST\nLAST', ...layers('roles/main', 'env/claude-main')].join('\n\n') + '\n')
  expect(readFileSync(join(vendor, 'claude-code/system-prompt.md'), 'utf8')).toBe('FIRST\nDROPPED\nLAST\n')
})

test('the build stops with the Claude Code version and the patch path when the patch does not apply or is missing', () => {
  writeFileSync(join(vendor, 'claude-code/system-prompt.md'), 'FIRST\nREWORDED\nLAST\n')
  expect(() => orchestratorText(vendor)).toThrow(BuildError)
  expect(() => orchestratorText(vendor)).toThrow(`${join(vendor, 'system-prompt.patch')} does not apply to the system prompt of Claude Code 1.2.3`)
  rmSync(join(vendor, 'system-prompt.patch'))
  expect(() => orchestratorText(vendor)).toThrow(`missing ${join(vendor, 'system-prompt.patch')}`)
})
