import type { PluginHookPayload, PluginHookRequests } from '@getpaseo/plugin/server'

export const TEMPORARY_TITLE_KEY = 'agentHarness.temporaryTitle'

const PROMPT_TITLE_LIMIT = 60
const TRAILING_HIGH_SURROGATE = /[\uD800-\uDBFF]$/

type WorkspaceCreate = PluginHookRequests['workspace.create.before']

export async function markTemporaryTitle({ request }: PluginHookPayload<'workspace.create.before'>): Promise<WorkspaceCreate | undefined> {
  try {
    if (request.title?.trim()) return undefined
    const line = firstLineOf(request.firstAgentContext?.prompt ?? '')
    if (line === '') return undefined
    const title = `${line} (auto-generated)`

    return { ...request, title, metadata: { ...request.metadata, [TEMPORARY_TITLE_KEY]: title } }
  } catch (error) {
    console.error('marking the temporary workspace title failed', error)
    return undefined
  }
}

function firstLineOf(prompt: string): string {
  const [line = ''] = prompt.trim().split(/\r?\n/)

  return line.replace(/\s+/g, ' ').slice(0, PROMPT_TITLE_LIMIT).replace(TRAILING_HIGH_SURROGATE, '').trim()
}
