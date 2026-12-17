import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { IsolatedPaseo, WebUi } from './harness'

export const APP_DIST = process.env.PASEO_APP_DIST ?? '/Applications/Paseo.app/Contents/Resources/app-dist'

export function playgroundScreenUrl(paseo: IsolatedPaseo): string {
  const serverId = paseo.client.getLastServerInfoMessage()?.serverId
  if (!serverId) throw new Error('missing serverId for the isolated daemon')
  return `http://127.0.0.1:${paseo.port}/h/${encodeURIComponent(serverId)}/plugin/${paseo.pluginId}/opener`
}

const INDEX_FILES = new Set(['index.html', 'index.html.br', 'index.html.gz'])
const RUN_STORAGE_KEY = '@session-opener-playground:run'
const APPROVAL_BYPASS_STORAGE_KEY = '@paseo:plugin-execution-approval-bypass'
const HEAD_OPEN = /<head[^>]*>/i

export interface PlaygroundWebUiInput {
  appDist: string
  target: string
  runId: string
}

export function createPlaygroundWebUi({ appDist, target, runId }: PlaygroundWebUiInput): WebUi {
  mkdirSync(target, { recursive: true })
  for (const entry of readdirSync(appDist)) {
    if (!INDEX_FILES.has(entry)) symlinkSync(join(appDist, entry), join(target, entry))
  }
  const html = readFileSync(join(appDist, 'index.html'), 'utf8')
  if (!HEAD_OPEN.test(html)) throw new Error(`no <head> in ${join(appDist, 'index.html')}`)
  writeFileSync(join(target, 'index.html'), html.replace(HEAD_OPEN, (head) => `${head}<script>${playgroundGuardScriptOf(runId)}</script>`))

  return { distDir: target }
}

export function playgroundGuardScriptOf(runId: string): string {
  return `(function () {
  var runId = ${JSON.stringify(runId)};
  if (localStorage.getItem(${JSON.stringify(RUN_STORAGE_KEY)}) !== runId) {
    localStorage.clear();
    localStorage.setItem(${JSON.stringify(RUN_STORAGE_KEY)}, runId);
  }
  localStorage.setItem(${JSON.stringify(APPROVAL_BYPASS_STORAGE_KEY)}, 'true');
  var loopback = ['localhost', '127.0.0.1', '[::1]'];
  function isPlaygroundDaemon(url) {
    if (url.host === location.host) return true;
    return url.port === location.port && loopback.indexOf(url.hostname) !== -1 && loopback.indexOf(location.hostname) !== -1;
  }
  window.WebSocket = new Proxy(window.WebSocket, {
    construct: function (target, args) {
      var url = new URL(String(args[0]), location.href);
      if (!isPlaygroundDaemon(url)) {
        throw new Error('Session opener playground: refused a connection to ' + url.host + ', this page talks only to the playground daemon at ' + location.host);
      }
      return Reflect.construct(target, args);
    }
  });
  document.addEventListener('DOMContentLoaded', function () {
    var banner = document.createElement('div');
    banner.textContent = 'Session opener playground: daemon ' + location.host + ', test data only';
    banner.setAttribute('style', 'position:fixed;left:50%;bottom:6px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;padding:2px 10px;border-radius:6px;background:#b45309;color:#fff;font:600 11px/1.6 system-ui,sans-serif;opacity:0.92');
    document.body.appendChild(banner);
  });
})();`
}
