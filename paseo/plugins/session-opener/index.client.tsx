import type { PluginClientContext } from '@getpaseo/plugin/client'

import { OpenerScreen } from './client/opener-screen'

const SCREEN_ID = 'opener'

export default function contribute(client: PluginClientContext) {
  const removers = [
    client.addScreen({ id: SCREEN_ID, title: 'Open session', Component: OpenerScreen }),
    client.addAction({
      id: 'open',
      title: 'Open session',
      icon: 'Search',
      context: 'global',
      run: ({ openScreen }) => openScreen({ screenId: SCREEN_ID }),
    }),
    client.addKeybinding({ action: 'open', combo: 'Mod+Shift+O' }),
    client.addCommandCenterItem({ id: 'open-session', action: 'open', keywords: ['session', 'resume', 'import', 'open', 'claude', 'codex', 'agent', 'archived'] }),
    client.addSlashCommand({
      name: 'open',
      description: 'Find a session, agent or workspace and open it',
      argumentHint: '<name, id or prefix>',
      context: 'agent',
      onSubmit: ({ args, openScreen }) => openScreen({ screenId: SCREEN_ID, params: { query: args } }),
    }),
  ]

  return () => {
    for (const remove of removers) remove()
  }
}
