import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { type Browser, chromium, type Page } from 'playwright'

import { createRepo, createSandbox, git, readJson, runCli, type Sandbox, writeConfig, writeFiles } from '../fixtures'
import { canConnect, E2E_ENABLED, type IsolatedDaemon, type ProcessEntry, processTreeOf, startIsolatedDaemon, stillRunning, waitFor } from './harness'

const SERVER = `const variable = process.argv[2] ?? 'PORT'
const label = process.argv[3] ?? 'app'
const port = Number(process.env[variable])
if (!Number.isInteger(port) || port <= 0) throw new Error(variable + ' is not set')
Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response(label + ':' + variable + ':' + port) })
console.log('listening on', port)
`

const FILES = {
  'package.json': JSON.stringify({ name: 'e2e-app', private: true, scripts: { dev: 'bun server.ts PORT package', build: 'echo build' } }),
  'bun.lock': '',
  'server.ts': SERVER,
  'mise.toml': '[tasks.web]\nrun = "bun server.ts WEB_PORT mise"\n\n[tasks.lint]\nrun = "echo lint"\n',
}

interface ScriptStatus {
  scriptName: string
  type: string
  port: number | null
  lifecycle: string
  terminalId: string | null
}

describe.skipIf(!E2E_ENABLED)('generated paseo.json in an isolated Paseo daemon', () => {
  let sandbox: Sandbox
  let daemon: IsolatedDaemon
  let browser: Browser
  let page: Page
  let repo: string

  beforeAll(async () => {
    sandbox = createSandbox('prg-e2e-')
    repo = createRepo({ sandbox, name: 'app', files: FILES })
    writeConfig({ sandbox, config: { projects: [{ path: repo, services: { web: { portEnv: ['WEB_PORT'] } } }] } })
    const generated = runCli({ sandbox, args: ['generate', '--config', sandbox.configPath, repo] })
    if (generated.status !== 0) throw new Error(`generate failed: ${generated.stdout}${generated.stderr}`)
    daemon = await startIsolatedDaemon({ sandbox })
    daemon.cli(['project', 'create', repo])
    daemon.cli(['workspace', 'create', '--isolation', 'local', '--path', repo])
    browser = await chromium.launch({ channel: 'chrome', timeout: 30_000 })
    page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  })

  afterAll(async () => {
    await browser?.close().catch(() => undefined)
    await daemon?.stop()
    if (process.env.PASEO_RUN_GENERATOR_E2E_KEEP !== '1') sandbox?.cleanup()
  })

  function scripts(cwd: string): ScriptStatus[] {
    return daemon.cliJson<ScriptStatus[]>(['script', 'ls', '--cwd', cwd])
  }

  function running(cwd: string, name: string): Promise<number> {
    return waitFor({
      what: `${name} running in ${cwd}`,
      probe: () => {
        const status = scripts(cwd).find(({ scriptName }) => scriptName === name)
        return status?.lifecycle === 'running' && status.port !== null ? status.port : null
      },
    })
  }

  async function served(cwd: string, name: string, port: number): Promise<string> {
    try {
      return await waitFor({ what: `HTTP on ${port}`, probe: async () => (await fetch(`http://127.0.0.1:${port}/`)).text() })
    } catch (error) {
      const terminalId = scripts(cwd).find(({ scriptName }) => scriptName === name)?.terminalId
      const output = terminalId ? daemon.cli(['terminal', 'capture', '--scrollback', terminalId]) : 'no terminal'
      throw new Error(`${name} did not serve on ${port}; terminal output:\n${output}`, { cause: error })
    }
  }

  async function stopped(cwd: string, name: string, port: number): Promise<void> {
    await waitFor({ what: `${name} stopped`, probe: () => (scripts(cwd).find(({ scriptName }) => scriptName === name)?.lifecycle === 'stopped' ? true : null) })
    await waitFor({ what: `port ${port} closed`, probe: async () => ((await canConnect(port)) ? null : true) })
  }

  async function openScriptsMenu(): Promise<void> {
    await page.getByTestId('workspace-scripts-button').click()
    await page.getByTestId('workspace-scripts-menu').waitFor({ state: 'visible' })
  }

  test('the daemon lists the generated services and scripts from both sources', () => {
    expect(scripts(repo).map(({ scriptName, type, lifecycle }) => ({ scriptName, type, lifecycle }))).toEqual([
      { scriptName: 'build', type: 'script', lifecycle: 'stopped' },
      { scriptName: 'dev', type: 'service', lifecycle: 'stopped' },
      { scriptName: 'lint', type: 'script', lifecycle: 'stopped' },
      { scriptName: 'web', type: 'service', lifecycle: 'stopped' },
    ])
  })

  test('the Run menu starts the mise service, which gets PASEO_PORT as WEB_PORT, and stops it', async () => {
    await page.goto(`http://127.0.0.1:${daemon.port}/`)
    await page.getByText('main', { exact: true }).first().click()
    await openScriptsMenu()
    await page.getByTestId('workspace-scripts-start-web').click()
    const port = await running(repo, 'web')

    expect(await served(repo, 'web', port)).toBe(`mise:WEB_PORT:${port}`)
    await page.keyboard.press('Escape')
    await openScriptsMenu()
    await page.getByTestId('workspace-scripts-stop-web').click()
    await stopped(repo, 'web', port)
  })

  test('paseo script start runs the package service on its allocated port and stop ends it', async () => {
    daemon.cli(['script', 'start', 'dev', '--cwd', repo])
    const port = await running(repo, 'dev')

    expect(port).not.toBe(daemon.port)
    expect(await served(repo, 'dev', port)).toBe(`package:PORT:${port}`)
    daemon.cli(['script', 'stop', 'dev', '--cwd', repo])
    await stopped(repo, 'dev', port)
  })

  test('a Paseo worktree is seeded with the local paseo.json and provisioned by the generated setup step', async () => {
    git({ cwd: repo, env: sandbox.env, args: ['checkout', '-q', '-b', 'with-preview'] })
    writeFiles({ dir: repo, files: { 'package.json': JSON.stringify({ name: 'e2e-app', private: true, scripts: { dev: 'bun server.ts PORT package', preview: 'bun server.ts PORT preview' } }) } })
    git({ cwd: repo, env: sandbox.env, args: ['commit', '-q', '-am', 'add preview'] })
    git({ cwd: repo, env: sandbox.env, args: ['checkout', '-q', 'main'] })
    const created = daemon.cliJson<{ cwd: string }>([
      'workspace', 'create', '--isolation', 'worktree', '--mode', 'checkout-branch', '--branch', 'with-preview', '--path', repo,
    ])
    const worktree = created.cwd

    await waitFor({
      what: 'worktree setup to provision paseo.json',
      timeoutMs: 60_000,
      probe: () => (existsSync(join(worktree, 'paseo.json')) && 'preview' in (readJson(join(worktree, 'paseo.json')).scripts as object) ? true : null),
    })
    expect(Object.keys(readJson(join(worktree, 'paseo.json')).scripts as object)).toEqual(['dev', 'lint', 'web', 'preview'])
    expect(git({ cwd: worktree, env: sandbox.env, args: ['status', '--porcelain'] })).toBe('')

    daemon.cli(['script', 'start', 'preview', '--cwd', worktree])
    const port = await running(worktree, 'preview')
    expect(await served(worktree, 'preview', port)).toBe(`preview:PORT:${port}`)
    daemon.cli(['script', 'stop', 'preview', '--cwd', worktree])
    await stopped(worktree, 'preview', port)
  })
})

describe.skipIf(!E2E_ENABLED)('isolated daemon startup failure', () => {
  test('a daemon that fails its readiness check is stopped with its whole process tree', async () => {
    const sandbox = createSandbox('prg-e2e-fail-')
    let tree: ProcessEntry[] = []
    try {
      const starting = startIsolatedDaemon({
        sandbox,
        ready: async ({ pid }) => {
          tree = await waitFor({ what: 'daemon worker processes', probe: () => {
            const entries = processTreeOf(pid)
            return entries.length > 2 ? entries : null
          } })
          throw new Error('forced readiness failure')
        },
      })

      await expect(starting).rejects.toThrow('forced readiness failure')
      expect(tree.length).toBeGreaterThan(2)
      expect(stillRunning(tree)).toEqual([])
    } finally {
      for (const { pid } of stillRunning(tree)) process.kill(pid, 'SIGKILL')
      sandbox.cleanup()
    }
  })
})
