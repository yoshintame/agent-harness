import { expect, test } from 'bun:test'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { orchestratorText } from '../scripts/build-orchestrator'

const root = realpathSync(join(import.meta.dir, '..'))
const read = (path: string) => readFileSync(join(root, path), 'utf8').trim()

test('Codex global instructions are the shared rules file itself', () => {
  expect(realpathSync(join(root, 'codex/instructions/AGENTS.md'))).toBe(join(root, 'shared/prompts/global-rules.md'))
})

test('the orchestrator prompt joins the system prompt, the role, the shared rules and the Claude rules', () => {
  const [, body] = orchestratorText('\nSYSTEM\n\n').split('<!-- agent-harness:orchestrator -->\n\n')
  expect(body).toBe(
    ['SYSTEM', read('shared/prompts/main-session.md'), read('shared/prompts/global-rules.md'), read('claude/orchestrator/rules.md')].join('\n\n') + '\n',
  )
})
