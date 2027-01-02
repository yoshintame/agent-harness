import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import type { PluginHookRequests } from '@getpaseo/plugin/server'

import { markTemporaryTitle } from '../server/temporary-title'

type Request = PluginHookRequests['workspace.create.before']

const KEY = 'agentHarness.temporaryTitle'
const source: Request['source'] = { kind: 'directory', path: '/work/repo' }

function requestOf(prompt: string | undefined, fields: Partial<Request> = {}): Request {
  return { source, firstAgentContext: { attachments: [], ...(prompt === undefined ? {} : { prompt }) }, ...fields }
}

describe('temporary workspace title', () => {
  let logged: ReturnType<typeof spyOn<Console, 'error'>>

  beforeEach(() => {
    logged = spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    logged.mockRestore()
  })

  test.each([
    ['one line', 'fix the login redirect', 'fix the login redirect (auto-generated)'],
    ['the first non-empty line with collapsed spaces', '\n  \r\n  fix\t the  redirect \r\nmore text', 'fix the redirect (auto-generated)'],
    ['exactly 60 characters', 'a'.repeat(60), `${'a'.repeat(60)} (auto-generated)`],
    ['a long line cut at 60 characters', 'a'.repeat(5000), `${'a'.repeat(60)} (auto-generated)`],
    ['a cut that ends with a space', `${'a'.repeat(59)} tail`, `${'a'.repeat(59)} (auto-generated)`],
    ['an emoji that fits', `${'a'.repeat(58)}😀 tail`, `${'a'.repeat(58)}😀 (auto-generated)`],
    ['an emoji the limit would split', `${'a'.repeat(59)}😀 tail`, `${'a'.repeat(59)} (auto-generated)`],
    ['a line that already ends with the mark', 'wait (auto-generated)', 'wait (auto-generated) (auto-generated)'],
  ])('a request without a title gets the marked first line and stores the same string: %s', async (_case, prompt, title) => {
    const request = requestOf(prompt)

    expect(await markTemporaryTitle({ request })).toStrictEqual({ ...request, title, metadata: { [KEY]: title } })
  })

  test('a blank title counts as no title, as in Paseo', async () => {
    const request = requestOf('fix it', { title: '  ' })

    expect(await markTemporaryTitle({ request })).toStrictEqual({ ...request, title: 'fix it (auto-generated)', metadata: { [KEY]: 'fix it (auto-generated)' } })
  })

  test('the other fields and the existing metadata are kept and the input is not changed', async () => {
    const request = requestOf('fix it', { background: true, metadata: { issue: { id: 7 } } })
    const before = structuredClone(request)

    const result = await markTemporaryTitle({ request })

    expect(result).toStrictEqual({ ...before, title: 'fix it (auto-generated)', metadata: { issue: { id: 7 }, [KEY]: 'fix it (auto-generated)' } })
    expect(request).toStrictEqual(before)
  })

  test.each([
    ['an explicit title', requestOf('fix it', { title: 'Release planning', metadata: { issue: 7 } })],
    ['an empty prompt', requestOf('')],
    ['a blank prompt', requestOf(' \n\t\r\n')],
    ['a context without a prompt', requestOf(undefined)],
    ['no first agent', { source }],
  ])('the request stays as it is: %s', async (_case, request) => {
    expect(await markTemporaryTitle({ request })).toBeUndefined()
    expect(logged).not.toHaveBeenCalled()
  })

  test.each([
    ['no request', undefined],
    ['a null request', null],
    ['a title that is not a string', { source, title: 7 }],
    ['a prompt that is not a string', { source, firstAgentContext: { prompt: { text: 'fix it' } } }],
    [
      'a field that throws',
      {
        get title(): string {
          throw new Error('synthetic')
        },
      },
    ],
  ])('a failure is logged and leaves the request as it is: %s', async (_case, request) => {
    expect(await markTemporaryTitle({ request: request as unknown as Request })).toBeUndefined()
    expect(logged).toHaveBeenCalledTimes(1)
  })
})
