import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type Browser, type BrowserContext, chromium } from 'playwright'

import { confineHttpTo, testEndpointCheckOf } from './sandbox'

const BROWSER_ENABLED = process.env.SESSION_OPENER_BROWSER === '1'
const WAIT_MS = 15_000

interface LocalServer {
  url: URL
  hits: string[]
  stop(): void
}

function startServer(handle: (path: string) => Response): LocalServer {
  const hits: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url)
      hits.push(pathname)
      return handle(pathname)
    },
  })

  return { url: new URL(`http://127.0.0.1:${server.port}/`), hits, stop: () => server.stop(true) }
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } })
}

describe.skipIf(!BROWSER_ENABLED)('browser sandbox', () => {
  let home = ''
  let outside: LocalServer
  let daemon: LocalServer
  let browser: Browser

  beforeAll(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'session-opener-sandbox-')))
    outside = startServer(() => new Response('outside', { headers: { 'content-type': 'text/plain' } }))
    daemon = startServer((path) => {
      if (path === '/hop') return redirect('/final')
      if (path === '/away') return redirect(new URL('/stolen', outside.url).href)
      if (path === '/away-by-name') return redirect(`http://localhost:${outside.url.port}/stolen`)
      if (path === '/same-port-other-host') return redirect(`http://[::1]:${daemon.url.port}/final`)
      return new Response(path === '/final' ? 'final' : 'page', { headers: { 'content-type': 'text/plain' } })
    })
    browser = await chromium.launch({
      channel: 'chrome',
      timeout: WAIT_MS,
      args: ['--no-proxy-server', '--host-resolver-rules=MAP localhost 127.0.0.1'],
      env: { ...process.env, HOME: home },
    })
  })

  afterAll(async () => {
    await browser?.close()
    outside?.stop()
    daemon?.stop()
    if (home !== '') rmSync(home, { recursive: true, force: true })
  })

  async function pageIn(context: BrowserContext): Promise<Record<string, string>> {
    const page = await context.newPage()
    page.setDefaultTimeout(WAIT_MS)
    await page.goto(daemon.url.href)
    const fetched = await page.evaluate(async (paths) => {
      const results: Record<string, string> = {}
      for (const path of paths) {
        results[path] = await fetch(path).then(
          (response) => response.text(),
          () => 'refused',
        )
      }
      return results
    }, ['/hop', '/away', '/away-by-name', '/same-port-other-host'])
    const navigated = await page.goto(new URL('/away', daemon.url).href).then(
      (response) => (response === null ? 'none' : String(response.status())),
      () => 'refused',
    )

    return { ...fetched, navigateAway: navigated }
  }

  test('without the redirect check a request to the test daemon follows a redirect to another port unchecked', async () => {
    outside.hits.length = 0
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const isTestEndpoint = testEndpointCheckOf(daemon.url)
    await context.route('**/*', (route) => {
      const endpoint = new URL(route.request().url())
      return endpoint.protocol === 'http:' && isTestEndpoint(endpoint) ? route.continue() : route.abort()
    })

    const results = await pageIn(context)
    await context.close()

    expect({ hop: results['/hop'], navigateAway: results.navigateAway, outsideHits: outside.hits.filter((path) => path === '/stolen').length > 0 }).toEqual({ hop: 'final', navigateAway: '200', outsideHits: true })
  })

  test('the sandbox follows a redirect only within the test daemon and refuses one to another port or host before anything is sent there', async () => {
    outside.hits.length = 0
    const context = await browser.newContext({ serviceWorkers: 'block' })
    await confineHttpTo(context, testEndpointCheckOf(daemon.url))

    const results = await pageIn(context)
    await context.close()

    expect({ results, outsideHits: outside.hits }).toEqual({
      results: { '/hop': 'final', '/away': 'refused', '/away-by-name': 'refused', '/same-port-other-host': 'refused', navigateAway: 'refused' },
      outsideHits: [],
    })
  })
})
