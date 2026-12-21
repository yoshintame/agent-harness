import { isIPv4 } from 'node:net'

import type { BrowserContext, Route } from 'playwright'

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const LOOPBACK_NAME = 'localhost'

export interface TestEndpoint {
  allows(endpoint: URL): boolean
  pinned(endpoint: URL): URL
}

export function testEndpointOf(test: URL): TestEndpoint {
  if (!isIPv4(test.hostname)) throw new Error(`the test endpoint must be an IPv4 address, got ${test.host}`)

  return {
    allows: (endpoint) => endpoint.port === test.port && (endpoint.hostname === test.hostname || endpoint.hostname === LOOPBACK_NAME),
    pinned: (endpoint) => {
      const pinned = new URL(endpoint.href)
      pinned.hostname = test.hostname
      return pinned
    },
  }
}

export async function confineHttpTo(context: BrowserContext, endpoint: TestEndpoint): Promise<void> {
  await context.route('**/*', (route) => routeWithin({ route, endpoint }))
}

interface RedirectTargetInput {
  url: URL
  status: number
  location: string | undefined
}

function redirectTargetOf({ url, status, location }: RedirectTargetInput): URL | null {
  if (!REDIRECT_STATUSES.has(status)) return null
  if (location === undefined) return null

  return new URL(location, url)
}

interface RouteWithinInput {
  route: Route
  endpoint: TestEndpoint
}

async function routeWithin({ route, endpoint }: RouteWithinInput): Promise<void> {
  const allowed = (target: URL) => target.protocol === 'http:' && endpoint.allows(target)
  const url = new URL(route.request().url())
  if (!allowed(url)) return route.abort()

  const response = await route.fetch({ url: endpoint.pinned(url).href, maxRedirects: 0 }).catch(() => null)
  if (response === null) return route.abort().catch(() => undefined)
  const target = redirectTargetOf({ url, status: response.status(), location: response.headers().location })
  if (target !== null && !allowed(target)) return route.abort()

  return route.fulfill({ response })
}
