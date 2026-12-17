import { afterAll, describe, expect, test } from 'bun:test'
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createPlaygroundWebUi, playgroundGuardScriptOf } from './e2e/playground-web-ui'
import { scratchDir } from './fixtures'

const scratch = scratchDir('session-opener-playground-ui-')
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const PLAYGROUND_HOST = '127.0.0.1:24680'

class FakeStorage {
  readonly values = new Map<string, string>()

  getItem(key: string): string | null {
    return this.values.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value)
  }

  clear(): void {
    this.values.clear()
  }
}

interface FakePage {
  opened: string[]
  banner: () => FakeElement | null
  connect: (url: string) => string
}

interface FakeElement {
  textContent: string
  style: string
}

interface LoadGuardInput {
  storage: FakeStorage
  runId: string
}

function loadGuard({ storage, runId }: LoadGuardInput): FakePage {
  const opened: string[] = []
  const listeners: (() => void)[] = []
  const appended: FakeElement[] = []
  class NativeWebSocket {
    constructor(url: string) {
      opened.push(url)
    }
  }
  const window = { WebSocket: NativeWebSocket as unknown as new (url: string) => unknown }
  const location = new URL(`http://${PLAYGROUND_HOST}/h/srv/plugin/x/opener`)
  const document = {
    addEventListener: (event: string, listener: () => void) => {
      if (event === 'DOMContentLoaded') listeners.push(listener)
    },
    createElement: () => {
      const element = { textContent: '', style: '', setAttribute: (_name: string, value: string) => Object.assign(element, { style: value }) }
      return element
    },
    body: { appendChild: (element: FakeElement) => appended.push(element) },
  }
  new Function('window', 'localStorage', 'location', 'document', playgroundGuardScriptOf(runId))(window, storage, location, document)

  return {
    opened,
    banner: () => {
      for (const listener of listeners.splice(0)) listener()
      return appended[0] ?? null
    },
    connect: (url) => {
      try {
        new window.WebSocket(url)
        return 'opened'
      } catch (error) {
        return (error as Error).message
      }
    },
  }
}

describe('playground web UI guard', () => {
  test('the page opens sockets only to the daemon that served it, by any loopback name, so the app cannot fall back to the real daemon on localhost:6767', () => {
    const page = loadGuard({ storage: new FakeStorage(), runId: 'run-1' })

    expect({
      playground: page.connect(`ws://${PLAYGROUND_HOST}/ws`),
      realByName: page.connect('ws://localhost:6767/ws'),
      realByAddress: page.connect('ws://127.0.0.1:6767/ws'),
      playgroundByName: page.connect('ws://localhost:24680/ws'),
      samePortOtherHost: page.connect('ws://192.168.1.5:24680/ws'),
      opened: page.opened,
    }).toEqual({
      playground: 'opened',
      realByName: `Session opener playground: refused a connection to localhost:6767, this page talks only to the playground daemon at ${PLAYGROUND_HOST}`,
      realByAddress: `Session opener playground: refused a connection to 127.0.0.1:6767, this page talks only to the playground daemon at ${PLAYGROUND_HOST}`,
      playgroundByName: 'opened',
      samePortOtherHost: `Session opener playground: refused a connection to 192.168.1.5:24680, this page talks only to the playground daemon at ${PLAYGROUND_HOST}`,
      opened: [`ws://${PLAYGROUND_HOST}/ws`, 'ws://localhost:24680/ws'],
    })
  })

  test('a new run wipes what an earlier run on the same port left in the origin, keeps it within one run, and always bypasses plugin approval', () => {
    const storage = new FakeStorage()
    storage.setItem('@paseo:daemon-registry', '[{"serverId":"real","connections":["localhost:6767"]}]')
    storage.setItem('@session-opener-playground:run', 'old-run')

    loadGuard({ storage, runId: 'new-run' })
    const afterNewRun = Object.fromEntries(storage.values)
    storage.setItem('@paseo:daemon-registry', '[{"serverId":"playground"}]')
    loadGuard({ storage, runId: 'new-run' })

    expect({ afterNewRun, afterReload: Object.fromEntries(storage.values) }).toEqual({
      afterNewRun: { '@session-opener-playground:run': 'new-run', '@paseo:plugin-execution-approval-bypass': 'true' },
      afterReload: { '@session-opener-playground:run': 'new-run', '@paseo:plugin-execution-approval-bypass': 'true', '@paseo:daemon-registry': '[{"serverId":"playground"}]' },
    })
  })

  test('the page shows which daemon it talks to once the document is loaded', () => {
    const page = loadGuard({ storage: new FakeStorage(), runId: 'run-1' })

    expect(page.banner()?.textContent).toBe(`Session opener playground: daemon ${PLAYGROUND_HOST}, test data only`)
  })

  test('the served folder links every file of the app bundle except the index pages, whose copy loads the guard before anything else', () => {
    const appDist = join(scratch, 'app-dist')
    mkdirSync(join(appDist, '_expo'), { recursive: true })
    writeFileSync(join(appDist, 'index.html'), '<!doctype html><html><head lang="x"><title>Paseo</title></head><body><script src="/_expo/app.js" defer></script></body></html>')
    for (const file of ['index.html.br', 'index.html.gz', 'manifest.json', '_expo/app.js']) writeFileSync(join(appDist, file), file)
    const target = join(scratch, 'served')

    const webUi = createPlaygroundWebUi({ appDist, target, runId: 'run-9' })
    const html = readFileSync(join(target, 'index.html'), 'utf8')

    expect({
      webUi,
      entries: readdirSync(target).toSorted(),
      links: ['_expo', 'manifest.json'].map((entry) => (lstatSync(join(target, entry)).isSymbolicLink() ? readlinkSync(join(target, entry)) : null)),
      indexIsLink: lstatSync(join(target, 'index.html')).isSymbolicLink(),
      html: html.replace(playgroundGuardScriptOf('run-9'), '<guard>'),
    }).toEqual({
      webUi: { distDir: target },
      entries: ['_expo', 'index.html', 'manifest.json'],
      links: [join(appDist, '_expo'), join(appDist, 'manifest.json')],
      indexIsLink: false,
      html: '<!doctype html><html><head lang="x"><script><guard></script><title>Paseo</title></head><body><script src="/_expo/app.js" defer></script></body></html>',
    })
  })
})
