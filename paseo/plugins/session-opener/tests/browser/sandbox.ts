import type { BrowserContext, Route } from 'playwright'

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export type EndpointCheck = (endpoint: URL) => boolean

export function testEndpointCheckOf(test: URL): EndpointCheck {
  return (endpoint) => endpoint.port === test.port && (endpoint.hostname === test.hostname || endpoint.hostname === 'localhost')
}

export async function confineHttpTo(context: BrowserContext, isTestEndpoint: EndpointCheck): Promise<void> {
  await context.route('**/*', (route) => routeWithin({ route, isTestEndpoint }))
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
  isTestEndpoint: EndpointCheck
}

async function routeWithin({ route, isTestEndpoint }: RouteWithinInput): Promise<void> {
  const allowed = (endpoint: URL) => endpoint.protocol === 'http:' && isTestEndpoint(endpoint)
  const url = new URL(route.request().url())
  if (!allowed(url)) return route.abort()

  const response = await route.fetch({ maxRedirects: 0 }).catch(() => null)
  if (response === null) return route.abort().catch(() => undefined)
  const target = redirectTargetOf({ url, status: response.status(), location: response.headers().location })
  if (target !== null && !allowed(target)) return route.abort()

  return route.fulfill({ response })
}
