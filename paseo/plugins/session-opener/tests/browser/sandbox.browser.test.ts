import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type Browser, type BrowserContext, chromium } from 'playwright'

import { confineHttpTo, testEndpointOf } from './sandbox'

const BROWSER_ENABLED = process.env.SESSION_OPENER_BROWSER === '1'
const WAIT_MS = 15_000

interface LocalServer {
  url: URL
  hits: string[]
  stop(): void
}

interface StartServerInput {
  hostname?: string
  port?: number
  handle: (path: string) => Response
}

function startServer({ hostname = '127.0.0.1', port = 0, handle }: StartServerInput): LocalServer {
  const hits: string[] = []
  const server = Bun.serve({
    hostname,
    port,
    fetch: (request) => {
      const { pathname } = new URL(request.url)
      hits.push(pathname)
      return handle(pathname)
    },
  })
  const host = hostname.includes(':') ? `[${hostname}]` : hostname

  return { url: new URL(`http://${host}:${server.port}/`), hits, stop: () => server.stop(true) }
}

function text(body: string): Response {
  return new Response(body, { headers: { 'content-type': 'text/plain', 'access-control-allow-origin': '*' } })
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location, 'access-control-allow-origin': '*' } })
}

describe.skipIf(!BROWSER_ENABLED)('browser sandbox', () => {
  let home = ''
  let outside: LocalServer
  let daemon: LocalServer
  let shadow: LocalServer
  let browser: Browser

  beforeAll(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'session-opener-sandbox-')))
    outside = startServer({ handle: () => text('outside') })
    daemon = startServer({
      handle: (path) => {
        if (path === '/hop') return redirect('/final')
        if (path === '/away') return redirect(new URL('/stolen', outside.url).href)
        if (path === '/away-by-name') return redirect(`http://localhost:${outside.url.port}/stolen`)
        if (path === '/same-port-other-host') return redirect(`http://[::1]:${daemon.url.port}/final`)
        return text(path === '/final' ? 'final' : 'page')
      },
    })
    shadow = startServer({ hostname: '::1', port: Number(daemon.url.port), handle: () => text('shadow') })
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
    shadow?.stop()
    if (home !== '') rmSync(home, { recursive: true, force: true })
  })

  function clearHits(): void {
    for (const server of [outside, daemon, shadow]) server.hits.length = 0
  }

  async function pageIn(context: BrowserContext): Promise<Record<string, string>> {
    const page = await context.newPage()
    page.setDefaultTimeout(WAIT_MS)
    await page.goto(daemon.url.href)
    const fetched = await page.evaluate(
      async (paths) => {
        const results: Record<string, string> = {}
        for (const path of paths) {
          results[path] = await fetch(path).then(
            (response) => response.text(),
            () => 'refused',
          )
        }
        return results
      },
      ['/hop', '/away', '/away-by-name', '/same-port-other-host', `http://localhost:${daemon.url.port}/final`],
    )
    const navigated = await page.goto(new URL('/away', daemon.url).href).then(
      (response) => (response === null ? 'none' : String(response.status())),
      () => 'refused',
    )

    return { ...fetched, navigateAway: navigated }
  }

  test('without the redirect check a request to the test daemon follows a redirect to another port unchecked', async () => {
    clearHits()
    const context = await browser.newContext({ serviceWorkers: 'block' })
    const endpoint = testEndpointOf(daemon.url)
    await context.route('**/*', (route) => {
      const target = new URL(route.request().url())
      return target.protocol === 'http:' && endpoint.allows(target) ? route.continue() : route.abort()
    })

    const results = await pageIn(context)
    await context.close()

    expect({ hop: results['/hop'], navigateAway: results.navigateAway, reachedOutside: outside.hits.includes('/stolen') }).toEqual({ hop: 'final', navigateAway: '200', reachedOutside: true })
  })

  test('a request Playwright fetches itself for localhost can reach another listener on the IPv6 loopback, whatever Chrome maps localhost to', async () => {
    clearHits()
    const context = await browser.newContext({ serviceWorkers: 'block' })
    await context.route('**/*', async (route) => {
      const response = await route.fetch({ maxRedirects: 0 }).catch(() => null)
      return response === null ? route.abort() : route.fulfill({ response })
    })

    const results = await pageIn(context)
    await context.close()

    expect(results[`http://localhost:${daemon.url.port}/final`]).toBe('shadow')
  })

  test('the sandbox follows a redirect only within the test daemon, refuses one to another port or host before anything is sent there, and sends localhost requests to the test IPv4 address only', async () => {
    clearHits()
    const context = await browser.newContext({ serviceWorkers: 'block' })
    await confineHttpTo(context, testEndpointOf(daemon.url))

    const results = await pageIn(context)
    await context.close()

    expect({ results, outsideHits: outside.hits, shadowHits: shadow.hits }).toEqual({
      results: {
        '/hop': 'final',
        '/away': 'refused',
        '/away-by-name': 'refused',
        '/same-port-other-host': 'refused',
        [`http://localhost:${daemon.url.port}/final`]: 'final',
        navigateAway: 'refused',
      },
      outsideHits: [],
      shadowHits: [],
    })
  })

  test('the sandbox accepts only an IPv4 test address', () => {
    expect(() => testEndpointOf(new URL('http://localhost:24680/'))).toThrow('the test endpoint must be an IPv4 address, got localhost:24680')
  })
})
