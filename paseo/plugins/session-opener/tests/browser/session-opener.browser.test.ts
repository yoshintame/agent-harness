import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { constants } from 'node:os'
import { basename, join } from 'node:path'

import { type Browser, chromium, type Locator, type Page } from 'playwright'

import { checkPreconditions, createLayout, DaemonProcesses, type IsolatedPaseo, removeLayout, startIsolatedPaseo } from '../e2e/harness'
import { APP_DIST, createPlaygroundWebUi, playgroundScreenUrl } from '../e2e/playground-web-ui'
import { startResponsesStub } from '../e2e/responses-stub'
import { type DeletedWorktreeSeed, seedArchivedAgent, seedArchivedPaseoWorktree, seedCodexSessionBelowProject, seedLiveAgentInDeletedWorktree, seedLiveAgents } from '../e2e/seeds'
import { git } from '../e2e/session-fixtures'
import { agentStateOf, directoryFactsOf, WorkspaceState, workspaceStateOf } from '../e2e/suite'

const BROWSER_ENABLED = process.env.SESSION_OPENER_BROWSER === '1'
const WAIT_MS = 15_000
const SCENARIO_DEADLINE_MS = 100_000
const BUN_TIMEOUT_MS = 180_000
const UNARCHIVE = 'Unarchive and open'
const MISSING = { exists: false, entries: [], branch: null }
const EMPTY = { exists: true, entries: [], branch: null }

interface BrowserRun {
  paseo: IsolatedPaseo
  page: Page
  openOpener(): Promise<void>
  search(query: string): Promise<void>
  openedAgent(workspaceId: string, title: string): Promise<void>
}

function scenario(name: string, run: (fixture: BrowserRun) => Promise<void>): void {
  test(name, async () => {
    checkPreconditions()
    const layout = createLayout()
    const daemons = new DaemonProcesses()
    let stub: ReturnType<typeof startResponsesStub> | undefined
    let startingPaseo: Promise<IsolatedPaseo> | undefined
    let launchingBrowser: Promise<Browser> | undefined
    let page: Page | undefined
    let cleanup: Promise<void> | undefined
    const cancellation = new AbortController()
    const cancelled = new Promise<never>((_, reject) => {
      cancellation.signal.addEventListener('abort', () => reject(cancellation.signal.reason), { once: true })
    })
    const close = () => cleanup ??= (async () => {
      try {
        const results = await Promise.allSettled([
          daemons.stopAll().then(async () => (await startingPaseo?.catch(() => undefined))?.stop()),
          launchingBrowser?.then((browser) => browser.close(), () => undefined),
        ])
        for (const result of results) {
          if (result.status === 'rejected') throw result.reason
        }
      } finally {
        stub?.stop()
        removeLayout(layout)
      }
    })()
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
    let interruption: (typeof signals)[number] | undefined
    const interrupted = (signal: (typeof signals)[number]) => {
      interruption ??= signal
      cancellation.abort(new Error(`Browser scenario interrupted by ${signal}`))
    }
    for (const signal of signals) process.on(signal, interrupted)
    const deadline = setTimeout(() => cancellation.abort(new Error(`Browser scenario exceeded its ${SCENARIO_DEADLINE_MS} ms deadline`)), SCENARIO_DEADLINE_MS)

    async function exercise() {
      stub = startResponsesStub()
      const webUi = createPlaygroundWebUi({ appDist: APP_DIST, target: join(layout.root, 'web-ui'), runId: basename(layout.root) })
      startingPaseo = startIsolatedPaseo({ layout, stubUrl: stub.url, webUi, daemons })
      const paseo = await startingPaseo
      cancellation.signal.throwIfAborted()

      const url = new URL(playgroundScreenUrl(paseo))
      const hostPath = url.pathname.slice(0, url.pathname.indexOf('/plugin/'))
      launchingBrowser = chromium.launch({
        channel: 'chrome',
        timeout: WAIT_MS,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        args: ['--no-proxy-server', '--host-resolver-rules=MAP localhost 127.0.0.1'],
        env: { ...process.env, HOME: layout.home, PASEO_HOME: layout.paseoHome },
      })
      const browser = await launchingBrowser
      cancellation.signal.throwIfAborted()
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 1000 } })
      const isTestEndpoint = (endpoint: URL) => endpoint.port === url.port && (endpoint.hostname === url.hostname || endpoint.hostname === 'localhost')
      await context.route('**/*', (route) => {
        const endpoint = new URL(route.request().url())
        return endpoint.protocol === 'http:' && isTestEndpoint(endpoint) ? route.continue() : route.abort()
      })
      let userMessagesSent = 0
      await context.routeWebSocket('**/*', (socket) => {
        const endpoint = new URL(socket.url())
        if (endpoint.protocol !== 'ws:' || !isTestEndpoint(endpoint)) {
          socket.close({ code: 1008, reason: 'Outside the test daemon' })
          return
        }
        const connection = socket.connectToServer()
        socket.onMessage((frame) => {
          if (typeof frame === 'string' && frame.includes('"send_agent_message_request"')) userMessagesSent += 1
          connection.send(frame)
        })
      })
      const tab = await context.newPage()
      page = tab
      tab.setDefaultTimeout(WAIT_MS)
      tab.setDefaultNavigationTimeout(WAIT_MS)
      tab.on('pageerror', (error) => console.error('Chrome page error:', error.message))
      tab.on('requestfailed', (request) => {
        if (new URL(request.url()).origin === url.origin) console.error('Chrome request failed:', request.url(), request.failure()?.errorText)
      })
      await tab.goto(url.origin)
      await visible(button(tab, 'Hosts'))

      await run({
        paseo,
        page: tab,
        openOpener: async () => {
          await tab.goto(url.href)
          await visible(tab.getByText(`Session opener playground: daemon ${url.host}, test data only`, { exact: true }))
          await visible(searchBox(tab))
        },
        search: (query) => searchBox(tab).fill(query),
        openedAgent: async (workspaceId, title) => {
          await tab.waitForURL((current) => current.origin === url.origin && current.pathname === `${hostPath}/workspace/${workspaceId}`)
          await visible(button(tab, title))
          await tab.waitForFunction(`document.title === ${JSON.stringify(title)}`)
        },
      })
      expect(userMessagesSent).toBe(0)
    }

    try {
      await Promise.race([exercise(), cancelled])
    } catch (error) {
      if (page) console.error(`Chrome at ${page.url()}`)
      const daemonLog = join(layout.root, 'daemon.log')
      if (existsSync(daemonLog)) console.error(readFileSync(daemonLog, 'utf8').split('\n').slice(-25).join('\n'))
      throw error
    } finally {
      clearTimeout(deadline)
      try {
        await close()
      } finally {
        for (const signal of signals) process.off(signal, interrupted)
        if (interruption) process.exit(128 + constants.signals[interruption])
      }
    }
  }, BUN_TIMEOUT_MS)
}

describe.skipIf(!BROWSER_ENABLED)('session opener in Chrome', () => {
  scenario('searches by name and ID prefix, then opens the selected live agent with Enter', async ({ paseo, page, openOpener, search, openedAgent }) => {
    const { dir, workspaceId, claude } = await seedLiveAgents({ paseo, tag: 'browser-live' })
    const title = 'browser-live claude live'
    await openOpener()
    await search('browser-live')
    await visible(button(page, `live: ${title}`))
    await visible(button(page, 'live: browser-live codex live'))
    await visible(button(page, 'workspace: browser-live-repo'))
    await search(claude.sessionId.slice(0, 12))
    await visible(button(page, `live: ${title}`))
    await button(page, 'live: browser-live codex live').waitFor({ state: 'hidden' })
    await button(page, 'workspace: browser-live-repo').waitFor({ state: 'hidden' })
    await searchBox(page).press('Enter')
    await openedAgent(workspaceId, title)
    await visible(page.getByText('hi', { exact: true }))
    expect(await agentStateOf(paseo, claude.agentId)).toEqual({ archived: false, title, workspaceId, cwd: dir })
  })

  scenario('opening an archived agent keeps it archived until the explicit unarchive action', async ({ paseo, page, openOpener, search, openedAgent }) => {
    const { dir, workspaceId, agentId } = await seedArchivedAgent({ paseo, tag: 'browser-archive' })
    const title = 'browser-archive archived agent'
    await openOpener()
    await search(title)
    await button(page, `archived: ${title}`).click()
    await openedAgent(workspaceId, title)
    expect(await agentStateOf(paseo, agentId)).toEqual({ archived: true, title, workspaceId, cwd: dir })

    await openOpener()
    await search(title)
    await clickAndWaitForToast(page, button(button(page, `archived: ${title}`), UNARCHIVE), 'Agent unarchived', () => openedAgent(workspaceId, title))
    expect(await agentStateOf(paseo, agentId)).toEqual({ archived: false, title, workspaceId, cwd: dir })
    expect(await workspaceStateOf(paseo, workspaceId)).toBe(WorkspaceState.Active)
  })

  scenario('cancel leaves a swept worktree missing and confirming restores its branch tip and files', async ({ paseo, page, openOpener, search, openedAgent }) => {
    const tag = 'browser-swept'
    const title = `${tag} deleted worktree`
    const branch = `${tag}-feature`
    const seed = await seedLiveAgentInDeletedWorktree({ paseo, tag })
    const { repo, worktree, agentId, workspaceId, tip } = seed
    const checkHistory = await sweptHistoryCheck(paseo, page, seed)
    expect(await workspaceStateOf(paseo, workspaceId)).toBe(WorkspaceState.Active)
    await paseo.restart()
    expect(await workspaceStateOf(paseo, workspaceId)).toBe(WorkspaceState.Archived)

    await openOpener()
    await search(title)
    const dialog = await recoveryDialog(page, title)
    await visible(dialog.getByText(`${worktree} no longer exists. Paseo will restore its worktree on branch ${branch}.`, { exact: true }))
    await button(dialog, 'Cancel').click()
    await dialog.waitFor({ state: 'hidden' })
    await visible(button(page, `archived: ${title}`))
    expect(await workspaceStateOf(paseo, workspaceId)).toBe(WorkspaceState.Archived)
    expect(directoryFactsOf(worktree)).toEqual(MISSING)
    expect(git(repo, ['rev-parse', branch])).toBe(tip)

    await button(button(page, `archived: ${title}`), UNARCHIVE).click()
    await clickAndWaitForToast(page, button(dialog, UNARCHIVE), 'Workspace and agent unarchived, worktree restored by Paseo', () => openedAgent(workspaceId, title))
    await checkHistory()
    expect(await agentStateOf(paseo, agentId)).toEqual({ archived: false, title, workspaceId, cwd: worktree })
    expect(await workspaceStateOf(paseo, workspaceId)).toBe(WorkspaceState.Active)
    expect(directoryFactsOf(worktree)).toEqual({ exists: true, entries: ['.git', 'README.md', 'feature.txt'], branch })
    expect(git(worktree, ['rev-parse', 'HEAD'])).toBe(tip)
    expect(readFileSync(join(worktree, 'feature.txt'), 'utf8')).toBe('feature.txt\n')
  })

  scenario('a swept worktree with no branch or origin opens the same history in an empty folder', async ({ paseo, page, openOpener, search, openedAgent }) => {
    const tag = 'browser-lost'
    const title = `${tag} deleted worktree`
    const seed = await seedLiveAgentInDeletedWorktree({ paseo, tag, deleteBranch: true })
    const { repo, worktree, agentId, workspaceId, tip } = seed
    const checkHistory = await sweptHistoryCheck(paseo, page, seed)
    const main = git(repo, ['rev-parse', 'main'])
    expect(tip).not.toBe(main)
    expect(git(repo, ['remote'])).toBe('')
    expect(directoryFactsOf(worktree)).toEqual(MISSING)
    expect(await workspaceStateOf(paseo, workspaceId)).toBe(WorkspaceState.Active)
    await paseo.restart()
    expect(await workspaceStateOf(paseo, workspaceId)).toBe(WorkspaceState.Archived)

    await openOpener()
    await search(title)
    const confirm = await emptyFolderConfirmation(page, title, worktree)
    await clickAndWaitForToast(page, confirm, 'Workspace and agent unarchived, empty folder created', () => openedAgent(workspaceId, title))
    await checkHistory()
    expect(await agentStateOf(paseo, agentId)).toEqual({ archived: false, title, workspaceId, cwd: worktree })
    expect(await workspaceStateOf(paseo, workspaceId)).toBe(WorkspaceState.Active)
    expect(directoryFactsOf(worktree)).toEqual(EMPTY)
    expect(git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'])).toBe(`refs/heads/main ${main}`)
    expect(git(repo, ['show', `${tip}:feature.txt`])).toBe('feature.txt')
  })

  scenario('an explicitly archived Paseo worktree with a deleted branch opens in an empty folder', async ({ paseo, page, openOpener, search, openedAgent }) => {
    const title = 'browser-nobranch paseo worktree'
    const { worktree, workspaceId, agentId, repo, tip } = await seedArchivedPaseoWorktree({ paseo, tag: 'browser-nobranch', deleteBranch: true })
    const keptRef = `refs/paseo/kept-commits/${tip}`
    expect(tip).not.toBe(git(repo, ['rev-parse', 'main']))
    expect(git(repo, ['rev-parse', keptRef])).toBe(tip)
    expect(await workspaceStateOf(paseo, workspaceId)).toBe(WorkspaceState.Archived)
    expect(directoryFactsOf(worktree)).toEqual(MISSING)
    await openOpener()
    await search(title)
    const confirm = await emptyFolderConfirmation(page, title, worktree)
    await clickAndWaitForToast(page, confirm, 'Workspace and agent unarchived, empty folder created', () => openedAgent(workspaceId, title))
    await visible(page.getByText('hi', { exact: true }))
    expect(await agentStateOf(paseo, agentId)).toEqual({ archived: false, title, workspaceId, cwd: worktree })
    expect(await workspaceStateOf(paseo, workspaceId)).toBe(WorkspaceState.Active)
    expect(directoryFactsOf(worktree)).toEqual(EMPTY)
    expect(git(repo, ['rev-parse', keptRef])).toBe(tip)
    expect(git(repo, ['show', `${keptRef}:feature.txt`])).toBe('feature.txt')
    expect(git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).toBe('refs/heads/main')
  })

  scenario('imports a Codex transcript into a workspace in the project containing its directory', async ({ paseo, page, openOpener, search, openedAgent }) => {
    const title = 'browser-import codex'
    const { dir, projectId, sessionId } = await seedCodexSessionBelowProject({ paseo, tag: 'browser-import' })
    expect(await agentIdsForSession(paseo, sessionId)).toEqual([])
    const originalWorkspaces = new Set((await paseo.client.fetchWorkspaces({ includeBackground: true })).entries.map(({ id }) => id))
    await openOpener()
    await search(title)
    await visible(button(page, `not in Paseo: ${title}`))
    await searchBox(page).press('Enter')
    const dialog = page.getByRole('dialog')
    await visible(dialog.getByText('Import session into Paseo', { exact: true }))
    await visible(dialog.getByRole('radio', { name: /New workspace in project browser-import-repo/ }))
    await visible(dialog.getByText(`The session will run in ${dir}`, { exact: true }))
    await clickAndWaitForToast(page, button(dialog, 'Import and open'), 'Session imported into a new workspace')
    const { entries } = await paseo.client.fetchWorkspaces({ includeBackground: true })
    const newWorkspaces = entries.filter(({ id }) => !originalWorkspaces.has(id))
    expect(newWorkspaces.map(({ workspaceDirectory, projectId }) => ({ workspaceDirectory, projectId }))).toEqual([{ workspaceDirectory: dir, projectId }])
    const [workspace] = newWorkspaces
    if (!workspace) throw new Error('the import did not create a workspace')

    const agents = await agentIdsForSession(paseo, sessionId)
    expect(agents).toHaveLength(1)
    const [agentId] = agents
    if (!agentId) throw new Error('the imported session has no agent')
    const agent = await agentStateOf(paseo, agentId)
    await openedAgent(workspace.id, title)
    expect(agent).toEqual({ archived: false, title, workspaceId: workspace.id, cwd: dir })
  })
})

function searchBox(page: Page): Locator {
  return page.getByRole('textbox', { name: 'Search sessions, agents and workspaces', exact: true })
}

function button(container: Page | Locator, name: string): Locator {
  return container.getByRole('button', { name, exact: true })
}

function visible(locator: Locator): Promise<void> {
  return locator.waitFor({ state: 'visible' })
}

async function recoveryDialog(page: Page, title: string): Promise<Locator> {
  const row = button(page, `archived: ${title}`)
  await visible(row.getByText('directory missing', { exact: true }))
  await visible(row.getByText('workspace archived', { exact: true }))
  await button(row, UNARCHIVE).click()
  const dialog = page.getByRole('dialog')
  await visible(dialog.getByText('Unarchive agent', { exact: true }))
  return dialog
}

async function emptyFolderConfirmation(page: Page, title: string, worktree: string): Promise<Locator> {
  const dialog = await recoveryDialog(page, title)
  await visible(dialog.getByText(`${worktree} no longer exists and its branch cannot be found. An empty folder will be created there: the history comes back, the code does not.`, { exact: true }))
  return button(dialog, UNARCHIVE)
}

async function clickAndWaitForToast(page: Page, confirm: Locator, toast: string, opened?: () => Promise<void>): Promise<void> {
  await Promise.all([visible(page.getByText(toast, { exact: true })), confirm.click(), opened?.()])
}

async function sweptHistoryCheck(paseo: IsolatedPaseo, page: Page, { agentId, sessionId, transcript }: DeletedWorktreeSeed): Promise<() => Promise<void>> {
  const originalTranscript = readFileSync(transcript)
  const assertHistory = async () => {
    expect((await paseo.client.fetchAgent(agentId))?.agent.persistence?.sessionId).toBe(sessionId)
    const timeline = await paseo.client.fetchAgentTimeline(agentId, { direction: 'tail', limit: 50, projection: 'canonical' })
    const messages = timeline.entries.flatMap(({ item }) =>
      item.type === 'user_message' || item.type === 'assistant_message' ? [{ type: item.type, text: item.text }] : [],
    )
    expect(messages).toEqual([{ type: 'user_message', text: 'hi' }])
  }
  await assertHistory()
  return async () => {
    await visible(page.getByText('hi', { exact: true }))
    expect(readFileSync(transcript)).toEqual(originalTranscript)
    await assertHistory()
  }
}

async function agentIdsForSession(paseo: IsolatedPaseo, sessionId: string): Promise<string[]> {
  const { entries } = await paseo.client.fetchAgents({ filter: { includeArchived: true } })
  return entries.filter(({ agent }) => agent.persistence?.sessionId === sessionId).map(({ agent }) => agent.id)
}
