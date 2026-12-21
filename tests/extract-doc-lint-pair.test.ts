import { afterAll, beforeAll, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const producer = resolve(import.meta.dir, '..')
const skills = join(producer, '.apm', 'skills')
const header = '### Порядок изложения спеки'
const roots = ['.claude/skills', '.agents/skills']

let home: string

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'doc-lint-pair-home-'))
  for (const name of ['extract', 'doc-lint']) {
    const result = Bun.spawnSync(['bun', join(producer, 'scripts', 'skill-dev.ts'), name], { env: { ...process.env, HOME: home }, stderr: 'pipe' })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  }
})

afterAll(() => rmSync(home, { force: true, recursive: true }))

function slug(heading: string): string {
  return heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-')
}

function markdownLinks(file: string): { target: string; anchor: string | null }[] {
  const text = readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '')
  return [...text.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1])
    .filter((href) => !/^[a-z]+:/i.test(href))
    .map((href) => {
      const [path, anchor] = href.split('#')
      return { target: path === '' ? file : resolve(dirname(file), path), anchor: anchor ?? null }
    })
}

function resolveExtract(root: string, self: string): string {
  return self === 'dev-doc-lint' && existsSync(join(root, 'dev-extract')) ? join(root, 'dev-extract') : join(root, 'extract')
}

function coverage(extract: string): { historyLint: boolean; order: boolean } {
  const types = join(extract, 'references', 'types.md')
  return {
    historyLint: existsSync(join(extract, 'scripts', 'history-lint.ts')),
    order: existsSync(types) && readFileSync(types, 'utf8').split('\n').includes(header),
  }
}

test('relative links and anchors in both skills resolve', () => {
  const files = ['extract/SKILL.md', 'extract/references/types.md', 'extract/references/audit.md', 'doc-lint/SKILL.md', 'doc-lint/references/launch.md'].map((file) => join(skills, file))
  const links = files.flatMap(markdownLinks)
  expect(links.length).toBeGreaterThan(0)
  for (const { target, anchor } of links) {
    expect(existsSync(target)).toBe(true)
    if (anchor === null) continue
    const headings = readFileSync(target, 'utf8').split('\n').filter((line) => line.startsWith('#')).map((line) => slug(line.replace(/^#+/, '')))
    expect(headings).toContain(decodeURIComponent(anchor))
  }
})

test('the router links only the two spec rows to the exposition order', () => {
  const router = readFileSync(join(skills, 'extract', 'SKILL.md'), 'utf8')
  const rows = router.split('\n').filter((line) => line.includes('references/types.md#порядок-изложения-спеки'))
  expect(rows).toHaveLength(2)
  expect(rows[0]).toContain('**business-spec**')
  expect(rows[1]).toContain('**implementation-spec**')
  expect(router.slice(router.indexOf('## Гарды'))).not.toContain('Порядок изложения')
})

test('scripts named by the skills exist', () => {
  expect(readFileSync(join(skills, 'extract', 'references', 'audit.md'), 'utf8')).toContain('<skill-dir>/scripts/audit-scope.ts')
  expect(existsSync(join(skills, 'extract', 'scripts', 'audit-scope.ts'))).toBe(true)
  expect(readFileSync(join(skills, 'doc-lint', 'references', 'launch.md'), 'utf8')).toContain('<skill-dir>/scripts/launch-auditor.ts')
  expect(existsSync(join(skills, 'doc-lint', 'scripts', 'launch-auditor.ts'))).toBe(true)
  const docLint = readFileSync(join(skills, 'doc-lint', 'SKILL.md'), 'utf8')
  expect(docLint).toContain('<extract>/scripts/history-lint.ts')
  expect(docLint).toContain('<extract>/scripts/audit-scope.ts --cleanup')
  expect(docLint).not.toContain('~/.claude/skills/extract/')
  expect(coverage(join(skills, 'extract'))).toEqual({ historyLint: true, order: true })
})

test('skill-dev materializes the pair in both roots and dev-doc-lint resolves dev-extract', () => {
  for (const root of roots) {
    for (const name of ['extract', 'doc-lint']) {
      const skill = readFileSync(join(home, root, `dev-${name}`, 'SKILL.md'), 'utf8')
      expect(skill).toContain(`name: dev-${name}\n`)
      expect(skill.replace(`name: dev-${name}\n`, `name: ${name}\n`)).toBe(readFileSync(join(skills, name, 'SKILL.md'), 'utf8'))
    }
    expect(existsSync(join(home, root, 'dev-doc-lint', 'references', 'launch.md'))).toBe(true)
    expect(existsSync(join(home, root, 'dev-extract', 'scripts', 'audit-scope.ts'))).toBe(true)
    expect(existsSync(join(home, root, 'dev-extract', 'references', 'audit.md'))).toBe(true)
    expect(existsSync(join(home, root, 'dev-doc-lint', 'scripts', 'launch-auditor.ts'))).toBe(true)
    const extract = resolveExtract(join(home, root), 'dev-doc-lint')
    expect(extract).toBe(join(home, root, 'dev-extract'))
    expect(coverage(extract)).toEqual({ historyLint: true, order: true })
  }
})

test('without dev-extract the pair falls back to an older extract and reports the missing section', () => {
  const fallback = mkdtempSync(join(tmpdir(), 'doc-lint-pair-fallback-'))
  try {
    for (const root of roots) {
      cpSync(join(home, root, 'dev-doc-lint'), join(fallback, root, 'dev-doc-lint'), { recursive: true })
      const old = join(fallback, root, 'extract')
      mkdirSync(join(old, 'scripts'), { recursive: true })
      mkdirSync(join(old, 'references'), { recursive: true })
      cpSync(join(skills, 'extract', 'scripts', 'history-lint.ts'), join(old, 'scripts', 'history-lint.ts'))
      writeFileSync(join(old, 'references', 'types.md'), '# Типы артефактов\n')
      const extract = resolveExtract(join(fallback, root), 'dev-doc-lint')
      expect(extract).toBe(old)
      expect(coverage(extract)).toEqual({ historyLint: true, order: false })
      expect(resolveExtract(join(fallback, root), 'doc-lint')).toBe(old)
    }
  } finally {
    rmSync(fallback, { force: true, recursive: true })
  }
})

test('launch rules keep the snapshot while a workspace is chosen and never wait without a bound', () => {
  const launch = readFileSync(join(skills, 'doc-lint', 'references', 'launch.md'), 'utf8')
  const docLint = readFileSync(join(skills, 'doc-lint', 'SKILL.md'), 'utf8')
  expect(launch).toContain('Несколько workspace — ещё не отказ: снимок не трогай')
  expect(launch).toMatch(/paseo wait <agentId> --timeout \d+ --json/)
  expect(launch).toContain('[--sha <sha>]')
  expect(docLint).toContain('при повторе с `--workspace`')
  expect(docLint).toContain('ручную цель и путь из чужого JSON не удаляй никогда')
  expect(launch).toContain('Истёкшее ожидание не значит, что агент закончил')
  expect(launch).toContain('Ещё работает — снимок не трогай')
  expect(docLint).toContain('в том числе после истёкшего ожидания, снимок не трогай')
  const audit = readFileSync(join(skills, 'extract', 'references', 'audit.md'), 'utf8')
  expect(audit).toContain('аудит не закончился без отчёта')
  expect(audit).toContain('Истёкшее ожидание завершением не считается')
  expect(audit).toContain('Внутри `/rewrite` автоматический аудит не запускай')
})
