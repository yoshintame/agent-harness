import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createContext, runInContext } from 'node:vm'

const skill = process.env.LINE_REPLAY_SKILL_DIR ?? join(import.meta.dir, '../.apm/skills/line')
const source = readFileSync(join(skill, 'scripts/ax.js'), 'utf8')
const markdown = readFileSync(join(skill, 'SKILL.md'), 'utf8')
const [open, search, choose, history, scroll, draft, photo, selection] =
  Array.from(markdown.matchAll(/```js\n([\s\S]*?)\n```/g), match => match[1])

const name = 'Example & Co'
const date = '4 апреля 2026 г.'
const greeting = 'Example & Co, สวัสดีครับ, 20:37'
const hello = 'Example, hello, 13:15'
const thai = 'สวัสดีครับ ช่วยเช็กให้หน่อยได้ไหมครับว่าสินค้าในรูปมีที่สาขาไหนบ้าง'
const path = '/private/tmp/sample.jpg'
const sample = `19 text field (settable) Поиск чатов и сообщений, Value: Example, Secondary Actions: Raise
24 button Чаты, 1, Закрыть список, Secondary Actions: Raise
25 row Secondary Actions: Raise
26 button Example & Co, превью, 14 апреля 2026 г., Secondary Actions: Raise
32 button Example &amp; Co, Secondary Actions: Raise
33 button Выкл. звук чата, Secondary Actions: Raise
34 button Открыть в отдельном окне, Secondary Actions: Raise
35 button Поиск чатов, Secondary Actions: Raise
36 button Звонок, Secondary Actions: Raise
37 button Заметки, Secondary Actions: Raise
38 button Еще, Secondary Actions: Raise
39 list Secondary Actions: Raise
40 row Secondary Actions: Raise
41 text Value: 4 апреля 2026 г., Secondary Actions: Raise
42 row Secondary Actions: Raise
43 text Secondary Actions: Raise, Value: Example & Co, สวัสดีครับ, 20:37
44 column Secondary Actions: Raise
45 button Secondary Actions: Raise
46 text entry area (settable) Введите текст, Secondary Actions: Raise
47 button Выбрать файл, Secondary Actions: Raise
The focused UI element is 46 text entry area (settable) Введите текст, Secondary Actions: Raise`
const compact = sample.replace(/^3[67] button .*\n/gm, '')
const empty = `${sample.split('\n')[0]}
24 text Value: 'example' Результатов не найдено., Secondary Actions: Raise`
const panel = `0 sheet Description: open, ID: open-panel
                78 row (selected)
                    79 cell (selected)
                        81 text field (selected, settable) URL: file:///private/tmp/sample.jpg, Value: sample.jpg, Secondary Actions: Open Finder item
                    82 cell (selected)
                    84 cell (selected)
                    86 cell (selected)
    109 button Open, ID: OKButton
    78 row (selected)
Note: Pay special attention to the content selected by the user.`

const focus = (frame: string, id: number) => {
  const lines = frame.split('\n').filter(line => !line.startsWith('The focused UI element'))
  const row = lines.find(line => line.startsWith(id + ' '))
  if (!row) throw new Error('Missing focus target')
  return [...lines, 'The focused UI element is ' + row].join('\n')
}

function definitions(task: string) {
  const parts = source.trim().split(/\n\n(?=var )/)
  const names = parts.map(part => part.split(' ')[1])
  const entry = markdown.split('\n').find(line => line.startsWith(`| ${task} |`))
  if (!entry) throw new Error('Missing dependency group')
  const ranges = ['lineOnly…lineAX', ...Array.from(entry.matchAll(/`(line\w+(?:…line\w+)?)`/g), hit => hit[1])]
  return ranges.flatMap(range => {
    const [start, end = start] = range.split('…')
    if (names.indexOf(start) < 0 || names.indexOf(end) < names.indexOf(start)) throw new Error(range)
    return parts.slice(names.indexOf(start), names.indexOf(end) + 1)
  }).join('\n\n')
}

async function replay(task: string, ...frames: string[]) {
  const actions: unknown[][] = []
  const outputs: unknown[] = []
  let snapshots = 0
  const lineApp = {
    async getAXState(options: unknown) {
      expect(options).toEqual({ emit: false, disableDiffing: true })
      const frame = frames[snapshots++]
      if (frame === undefined) throw new Error('Unexpected AX read')
      return frame
    },
    async click(id: number) { actions.push(['click', id]) },
    async pressKey(key: string) { actions.push(['key', key]) },
    async paste(value: string) { actions.push(['paste', value]) },
    async setValue(id: number, value: string) { actions.push(['setValue', id, value]) },
    async scroll(point: number[], direction: string, amount: number) { actions.push(['scroll', point, direction, amount]) },
  }
  const context = createContext({
    cua: { getApp: async (appName: string) => {
      expect(appName).toBe('LINE')
      return lineApp
    } },
    nodeRepl: { write: (value: unknown) => outputs.push(value) },
  })
  const run = (code: string, keep = '') => runInContext(`(async () => {
    ${code}
    Object.assign(globalThis, { ${keep} })
  })()`, context)
  expect(open).toBe("var lineApp = await cua.getApp('LINE')")
  await run(open, 'lineApp')
  runInContext(definitions(task), context)
  return { run, context, actions, outputs, reads: () => snapshots }
}

function sizes(task: string, frame: string, outputs: unknown[]) {
  expect(outputs).toHaveLength(1)
  const emitted = JSON.stringify(outputs[0])
  expect(emitted).not.toContain('AX-')
  console.info(`${task}: ${Buffer.byteLength(frame)} → ${Buffer.byteLength(emitted)} bytes, 1 output`)
}

const find = 'Поиск и открытие'
const read = 'Чтение'
const fill = 'Черновик'
const file = 'Диалог файла'
const keepSearch = 'query, chat, group, found'
const hit = { group: 'Чаты', count: 1, candidates: [26], complete: true }
const wrong = sample.replace('Example &amp; Co', 'AX-NEIGHBOR')
const duplicate = sample.replace('Чаты, 1', 'Чаты, 2').replace('32 button',
  '27 row Secondary Actions: Raise\n28 button Example & Co, AX-PRIVATE, 20:46\n32 button')

test('search handles row wrappers and transient empty results, then opens by fresh index only after inspection', async () => {
  const old = wrong.replaceAll('Value: Example', 'Value: AX-OLD').replace('превью', 'AX-OLD')
  const shown = focus(wrong, 19)
  const ui = await replay(find, old, focus(old, 19), empty, shown, shown.replace('26 button', '86 button'), compact)
  await ui.run(search, keepSearch)
  expect(ui.outputs).toEqual([hit])
  expect(ui.actions).toEqual([['click', 19], ['key', 'super+a'], ['paste', 'Example']])
  expect(ui.reads()).toBe(4)
  sizes('Search', shown, ui.outputs)
  await ui.run(choose)
  expect(ui.actions.at(-1)).toEqual(['click', 86])
  expect(ui.outputs.at(-1)).toEqual({ opened: true })
  expect(ui.reads()).toBe(6)
})

test('phrase search exposes only matching chat indices, then only matching messages', async () => {
  const frame = wrong.replaceAll('Value: Example', 'Value: hello').replace('32 button', `27 button сообщение, 2, Закрыть список, Secondary Actions: Raise
28 row Secondary Actions: Raise
29 button Secondary Actions: Raise, AX-OTHER, hello, 20:10
30 row Secondary Actions: Raise
31 button Secondary Actions: Raise, Example & Co, AX-PREVIEW, 20:10
32 button`)
  const ui = await replay(find, previous, frame, frame, withHello)
  await ui.run(search.replace("'Example'", "'hello'").replace("'Чаты'", "'сообщение'"), keepSearch)
  expect(ui.outputs).toEqual([{ group: 'сообщение', count: 2, candidates: [31], complete: true }])
  sizes('Phrase', frame, ui.outputs)
  await ui.run(choose)
  expect(ui.actions.at(-1)).toEqual(['click', 31])
  expect(ui.outputs.at(-1)).toEqual({ opened: true })
  const reading = await replay(read, withHello)
  Object.assign(reading.context, { chat: name, group: ui.context.group, query: ui.context.query })
  await reading.run(history)
  expect(reading.outputs).toEqual([[{ date, text: hello }]])
})

test('search never pastes in friends or after focus loss', async () => {
  const ui = await replay(find, sample.replace('Поиск чатов и сообщений', 'Поиск среди друзей'), sample, sample)
  await ui.run(search)
  await ui.run(search)
  expect(ui.actions).toEqual([['click', 19]])
  expect(ui.outputs).toEqual(Array(2).fill({ status: 'Check field and focus' }))
})

test('quoted empty result matches its own query only and stops after two immediate retries', async () => {
  const ui = await replay(find, focus(sample, 19), empty, empty, empty, empty.replace("'example'", "'other'"))
  await ui.run(search)
  expect(ui.outputs).toEqual([{ status: 'No results' }])
  expect(ui.actions).toEqual([['key', 'super+a'], ['paste', 'Example']])
  expect(ui.reads()).toBe(4)
  expect(await ui.run("return lineSearch(await lineAX(), 'Example', 'Example & Co')"))
    .toEqual({ status: 'Group not confirmed' })
})

test('opening refuses stale, partial, ambiguous, unrelated and cross-group results', async () => {
  const frames = [
    sample.replaceAll('Value: Example', 'Value: other'),
    sample.replace('Чаты, 1', 'Чаты, 2'),
    duplicate,
    sample.replace('Example & Co, превью', 'Example & Company, AX-OTHER'),
    sample.replace('25 row', '21 button сообщение, 1, Закрыть список\n25 row'),
  ]
  for (const frame of frames) {
    const ui = await replay(find, previous, next, frame)
    await ui.run(search, keepSearch)
    await ui.run(choose)
    expect(ui.actions).toEqual([['key', 'super+a'], ['paste', 'Example']])
    expect(ui.outputs).toEqual([hit, { opened: false }])
  }

  const ui = await replay(find, duplicate)
  Object.assign(ui.context, { chat: name, query: 'Example' })
  expect(await ui.run('return lineSearch(await lineAX(), query, chat)'))
    .toEqual({ ...hit, count: 2, candidates: [26, 28] })
})

test('matching sidebar entry does not confirm the wrong right pane', async () => {
  const ui = await replay(find, previous, next, next, wrong)
  await ui.run(search, keepSearch)
  await ui.run(choose)
  expect(ui.actions).toEqual([['key', 'super+a'], ['paste', 'Example'], ['click', 26]])
  expect(ui.outputs).toEqual([hit, { opened: false }])
})

test('opening requires a unique result in the inspected group before refreshing', async () => {
  const ui = await replay(find)
  for (const found of [{ status: 'No results' }, { ...hit, complete: false }, { ...hit, candidates: [26, 28] }]) {
    ui.context.found = found
    await ui.run(choose)
  }
  expect(ui.outputs).toEqual(Array(3).fill({ opened: false }))
  expect(ui.actions).toEqual([])
  expect(ui.reads()).toBe(0)
})

const withHello = sample.replace('44 column', `51 row Secondary Actions: Raise
52 text Value: ${hello}, Secondary Actions: Raise
44 column`)

test('both headers preserve dates and text order, skipping child buttons, sidebar and content after column', async () => {
  const frame = withHello.replace('44 column', `53 button Secondary Actions: Raise, Example, AX-CHILD, 13:15
54 row Secondary Actions: Raise
55 text Value: Сегодня, Secondary Actions: Raise
56 row Secondary Actions: Raise
57 text Value: ФОТО, sample.jpg, 20:45, Secondary Actions: Raise
58 row Secondary Actions: Raise
59 text Value: Невозможно расшифровать (Letter Sealing), Secondary Actions: Raise
44 column`).replace('45 button', '60 text Value: AX-PRIVATE\n45 button')
  const ui = await replay(read, frame, compact)
  ui.context.chat = name
  await ui.run(history)
  expect(ui.outputs).toEqual([[
    { date, text: greeting }, { date, text: hello },
    { date: 'Сегодня', text: 'ФОТО, sample.jpg, 20:45' }, { date: 'Сегодня', gap: true },
  ]])
  sizes('History', frame, ui.outputs)
  await ui.run(history)
  expect(ui.outputs[1]).toEqual([{ date, text: greeting }])
})

test('history fails closed on the wrong chat, ambiguous header or list, and missing composer', async () => {
  const frames = [wrong, sample + '\n' + wrong, sample.replace('39 list', '20 list\n39 list'), sample.split('46 text')[0]]
  const ui = await replay(read, ...frames)
  ui.context.chat = name
  for (let i = 0; i < frames.length; i++) await ui.run(history)
  expect(ui.outputs).toEqual(Array(frames.length).fill('Check chat and list'))
})

test('scroll overlaps in order and carries a date without deduplicating earlier messages', async () => {
  const recent = withHello.replace(/^4[01] .*\n/gm, '')
  const older = withHello.replace('42 row', `60 row Secondary Actions: Raise
61 text Value: ${hello}, Secondary Actions: Raise
42 row`)
  const ui = await replay(read, recent, older, older)
  Object.assign(ui.context, { chat: name, x: 10, y: 20 })
  await ui.run(history, 'history')
  expect(ui.outputs[0]).toEqual([{ date: null, text: greeting }, { date: null, text: hello }])
  await ui.run(scroll, 'history')
  await ui.run(scroll, 'history')
  expect(ui.outputs.slice(1)).toEqual(['Earlier rows added', 'No change'])
  expect(ui.actions).toEqual(Array(2).fill(['scroll', [10, 20], 'up', 3]))
  expect(await ui.run('return lineLast(history, 3)')).toEqual([
    { date, text: hello }, { date, text: greeting }, { date, text: hello },
  ])
})

test('a gap, a single text, a repeated overlap or a missing page cannot extend history', async () => {
  const ui = await replay(read)
  const first = { text: greeting }
  const second = { text: hello }
  const current = [first, second, first, second]
  ui.context.current = current
  for (const older of [null, [{ date }], [second, first], [{ date }, first, second], [{ date }, ...current], [second, { gap: true }]]) {
    ui.context.older = older
    const result = await ui.run('return lineOlder(current, older)')
    expect(result.history).toEqual(current)
    expect(result.status).not.toBe('Earlier rows added')
  }
})

const composer = 'text entry area (settable) Введите текст'
const populated = sample.replaceAll(composer, composer + ', Value: ' + thai)

test('draft accepts an exact focused placeholder without Value, then checks the complete Thai text', async () => {
  const ui = await replay(fill, sample, populated)
  ui.context.chat = name
  await ui.run(draft)
  expect(ui.actions).toEqual([['paste', thai]])
  expect(ui.outputs).toEqual([{ chat: name, draft: thai }])
  sizes('Draft', populated, ui.outputs)
})

test('draft checks the new index after focus, and rejects changed text or header after paste', async () => {
  for (const after of [populated, populated.replaceAll(thai, thai + '!'), wrong, focus(populated, 19)]) {
    const ui = await replay(fill, focus(compact, 19), sample.replaceAll('46 text', '90 text'), after)
    ui.context.chat = name
    await ui.run(draft)
    expect(ui.actions).toEqual([['click', 46], ['paste', thai]])
    expect(ui.outputs).toEqual([after === populated ? { chat: name, draft: thai } : 'Check chat, focus and draft'])
  }
})

test('draft leaves unknown placeholders, existing drafts and ambiguous editors untouched', async () => {
  const frames = [
    wrong, populated, sample.replaceAll(composer, composer + '…'),
    sample.replaceAll(composer, composer + ', Value:  '),
    sample.replaceAll(composer, 'text entry area (settable)'),
    sample.replace('is 46 ' + composer, 'is 46 ' + composer + ', Value: AX-DRAFT'),
    sample.replace('47 button', '70 ' + composer + '\n47 button'),
  ]
  const ui = await replay(fill, ...frames)
  ui.context.chat = name
  for (let i = 0; i < frames.length; i++) await ui.run(draft)
  expect(ui.actions).toEqual([])
  expect(ui.outputs).toEqual(Array(frames.length).fill('Check chat, focus and draft'))
})

test('draft rechecks focus, header and emptiness after clicking', async () => {
  const unfocused = focus(sample, 19)
  for (const next of [wrong, unfocused, populated]) {
    const ui = await replay(fill, unfocused, next)
    ui.context.chat = name
    await ui.run(draft)
    expect(ui.actions).toEqual([['click', 46]])
  }
})

const goTo = `0 sheet Description: open, ID: open-panel
1 sheet ID: GoToWindow
3 text field (settable) Value: /private/tmp/test.jpg, ID: PathTextField`
const entered = focus(goTo.replace('/private/tmp/test.jpg', path), 3)

test('photo sets PathTextField, checks focus, and separately verifies one full selected URL without confirmation', async () => {
  const ui = await replay(file, goTo, entered, panel)
  await ui.run(photo, 'photo')
  expect(ui.outputs).toEqual([{ photo: path, focused: true }])
  await ui.run(selection)
  expect(ui.actions).toEqual([['setValue', 3, path]])
  expect(ui.outputs[1]).toEqual({ selected: path })
  sizes('File', panel, ui.outputs.slice(1))
})

test('photo stops on a missing sheet, wrong path or lost focus', async () => {
  const ui = await replay(file, panel, goTo, focus(goTo, 3), goTo, focus(entered, 1))
  for (let attempt = 0; attempt < 3; attempt++) await ui.run(photo)
  expect(ui.actions).toEqual(Array(2).fill(['setValue', 3, path]))
  expect(ui.outputs).toEqual(Array(3).fill('Check path and focus'))
})

test('selection rejects duplicate, partial, wrong, malformed or unconfirmed paths', async () => {
  const frames = [
    panel.replace('open-panel', 'GoToWindow'),
    panel.replace('/private/tmp/', '/other/'),
    panel.replaceAll('Value: sample', 'Value: other'),
    panel.replace('/sample', '/%xx'),
    panel.replace('81 text', '87 row (selected)\n 81 text'),
    panel.replace('81 text', '82 text field (selected, settable) URL: file:///other.jpg\n 81 text'),
    panel.replace('81 text', '82 text field (settable, selected) URL: file:///other.jpg\n 81 text'),
    panel.replace('(selected, settable)', '(settable)'),
    panel.replace('OKButton', 'CancelButton'),
    panel + '\n1 sheet ID: GoToWindow',
  ]
  const ui = await replay(file, ...frames)
  ui.context.photo = path
  for (let i = 0; i < frames.length; i++) await ui.run(selection)
  expect(ui.outputs).toEqual(Array(frames.length).fill('Selection not confirmed'))
  expect(ui.actions).toEqual([])
})

const previous = focus(wrong.replaceAll('Value: Example', 'Value: old').replace('превью', 'AX-OLD'), 19)
const next = focus(wrong, 19)
const phraseSearch = search.replace("'Example'", "'hello'").replace("'Чаты'", "'сообщение'")
const phraseResults = next.replaceAll('Value: Example', 'Value: hello').replace('Чаты, 1', 'сообщение, 1')

test('unchanged results with new indices never confirm a changed query', async () => {
  const stale = previous.replaceAll('Value: old', 'Value: Example').replace('26 button', '91 button')
  const ui = await replay(find, previous, stale, empty, stale)
  await ui.run(search, keepSearch)
  expect(ui.outputs).toEqual([{ status: 'Results not refreshed' }])
  expect(ui.reads()).toBe(4)
  await ui.run(choose)
  expect(ui.actions).toEqual([['key', 'super+a'], ['paste', 'Example']])
})

test('delayed phrase results must replace the old list before inspection', async () => {
  const old = phraseResults.replaceAll('Value: hello', 'Value: old').replace('превью', 'AX-OLD')
  const stale = old.replaceAll('Value: old', 'Value: hello')
  const ui = await replay(find, old, stale, phraseResults.replace('26 button', '96 button'))
  await ui.run(phraseSearch)
  expect(ui.outputs).toEqual([{ group: 'сообщение', count: 1, candidates: [96], complete: true }])
})

test('changed previews invalidate an inspected result before clicking even when names match', async () => {
  const ui = await replay(find, previous, next, next.replace('превью', 'AX-CHANGED'), sample)
  await ui.run(search, keepSearch)
  await ui.run(choose)
  expect(ui.actions).toEqual([['key', 'super+a'], ['paste', 'Example']])
  expect(ui.outputs).toEqual([hit, { opened: false }])
})

test('an already visible namesake cannot prove a switch', async () => {
  const ui = await replay(find, previous, next, sample, sample)
  await ui.run(search, keepSearch)
  await ui.run(choose)
  expect(ui.actions).toEqual([['key', 'super+a'], ['paste', 'Example']])
  expect(ui.outputs).toEqual([hit, { opened: false }])
})

test('phrase opening requires evidence beyond the new header', async () => {
  const ui = await replay(find, previous, phraseResults, phraseResults, sample)
  await ui.run(phraseSearch, keepSearch)
  await ui.run(choose)
  expect(ui.actions.at(-1)).toEqual(['click', 26])
  expect(ui.outputs.at(-1)).toEqual({ opened: false })
})

test('multiline messages retain Thai continuations, prices, timestamps and second-line matches', async () => {
  const text = 'Example & Co, สวัสดีครับ\nราคาเท่าไร\n46 บาท, 20:37'
  const frame = sample.replace(greeting, text)
  const ui = await replay(read, frame, frame.replace('text Secondary Actions: Raise, Value: ' + text, 'text Value: ' + text + ', Secondary Actions: Raise'))
  Object.assign(ui.context, { chat: name, query: 'ราคาเท่าไร', group: 'сообщение' })
  await ui.run(history)
  await ui.run(history)
  expect(ui.outputs).toEqual([[{ date, text }], [{ date, text }]])
})

test('truncated history is explicit and never anchors a merge', async () => {
  for (const text of ['Example, hello…', 'Example, hello...\n[truncated]', 'Example, hello… , 13:15', 'Example, hello\n46 บาท']) {
    const ui = await replay(read, withHello.replace(hello, text))
    ui.context.chat = name
    await ui.run(history, 'history')
    expect(ui.outputs).toEqual([[{ date, text: greeting }, { date, text, truncated: true }]])
    expect(await ui.run('return lineOlder(history.slice(1), history).history')).toEqual([
      { text: greeting }, { text, truncated: true },
    ])
  }
})

test('a blank first draft line never permits paste over a continuation', async () => {
  for (const tail of ['\nส่วนตัว', '\n46 บาท', '\n\nAX-DRAFT']) {
    const occupied = sample.replaceAll(composer + ', Secondary Actions: Raise', composer + ', Value: ' + tail)
    const ui = await replay(fill, occupied, populated)
    ui.context.chat = name
    await ui.run(draft)
    expect(ui.actions).toEqual([])
  }
})

test('a matching first draft line cannot hide extra text after paste', async () => {
  const extra = populated.replaceAll(thai + ', Secondary Actions: Raise', thai + '\nส่วนตัว')
  const ui = await replay(fill, sample, extra)
  ui.context.chat = name
  await ui.run(draft)
  expect(ui.outputs).toEqual(['Check chat, focus and draft'])
  expect(ui.actions).toEqual([['paste', thai]])
})

test('a single file survives multiple cells and an exact focused row summary', async () => {
  const encoded = panel.replace('tmp/sample.jpg', 'tmp/%73ample.jpg')
  for (const frame of [panel, encoded + '\nThe focused UI element is 78 row (selected)', panel.replace(/^ *8[246] cell .*$/gm, '')]) {
    const ui = await replay(file, frame)
    ui.context.photo = path
    await ui.run(selection)
    expect(ui.outputs).toEqual([{ selected: path }])
    expect(ui.actions).toEqual([])
  }
})

test('file selection rejects conflicting indices, out-of-row URLs, multiple files and disabled Open', async () => {
  const second = `                90 row (selected)
                    91 cell (selected)
                        92 text field (selected, settable) URL: file:///private/tmp/other.jpg, Value: other.jpg, Secondary Actions: Open Finder item`
  const single = panel.replace(/^ *8[246] cell .*\n/gm, '').split('\n    78 row')[0]
  const frames = [
    single.replace('    109 button', '    78 button conflict\n    109 button'),
    single.replace('                        81', '            81'),
    single.replace('                        81', '                80 row\n                        81'),
    panel.replace('    109 button', second + '\n    109 button'),
    panel.replace('    109 button', second.split('\n')[2] + '\n    109 button'),
    panel.replace('    78 row (selected)\nNote', '    78 row (selected), different\nNote'),
    panel.replace('    78 row (selected)\nNote', '    99 row (selected)\nNote'),
    panel.replace('button Open', 'button (disabled) Open'),
    panel.replace('    109 button', '    102 button (disabled) Open, ID: OKButton\n    109 button'),
    panel + '\nThe focused UI element is 78 row',
  ]
  for (const frame of frames) {
    const ui = await replay(file, frame)
    ui.context.photo = path
    await ui.run(selection)
    expect(ui.outputs).toEqual(['Selection not confirmed'])
    expect(ui.actions).toEqual([])
  }
})

test('a previously inspected result expires on the next search even if both responses look identical', async () => {
  const ui = await replay(find, previous, next, previous, next, next, compact)
  await ui.run(search, keepSearch)
  await ui.run(search)
  await ui.run(choose)
  expect(ui.outputs).toEqual([hit, hit, { opened: false }])
  expect(ui.reads()).toBe(4)
})

test('a sender name or truncated hit cannot confirm a phrase in the message body', async () => {
  const results = phraseResults.replaceAll('Value: hello', 'Value: Example')
  for (const frame of [sample, sample.replace(greeting, 'Example & Co, Example…, 20:37')]) {
    const ui = await replay(find, previous, results, results, frame)
    await ui.run(search.replace("'Чаты'", "'сообщение'"), keepSearch)
    await ui.run(choose)
    expect(ui.outputs.at(-1)).toEqual({ opened: false })
  }
})

test('an ambiguous previous header cannot hide an already visible namesake', async () => {
  const frame = next.replace('32 button', '27 button сообщение, 0, Закрыть список\n32 button').replace('39 list', `51 button Example &amp; Co
52 button Выкл. звук чата
53 button Открыть в отдельном окне
54 button Поиск чатов
55 button Еще
39 list`)
  const ui = await replay(find, previous, next, frame, sample)
  await ui.run(search, keepSearch)
  await ui.run(choose)
  expect(ui.actions).toEqual([['key', 'super+a'], ['paste', 'Example']])
  expect(ui.outputs).toEqual([hit, { opened: false }])
})

test('multiline draft verification requires all lines and the same focus value', async () => {
  const body = 'สวัสดีครับ\n46 บาท'
  const full = populated.replaceAll(thai, body)
  const mismatch = full.replace('46 บาท', '45 บาท')
  const ui = await replay(fill, sample, full, sample, mismatch)
  Object.assign(ui.context, { chat: name, body })
  expect(await ui.run('return lineDraft(chat, body)')).toBe(true)
  expect(await ui.run('return lineDraft(chat, body)')).toBe(false)
  expect(ui.actions).toEqual([['paste', body], ['paste', body]])
})

test('the selected file and enabled Open must belong to the same sheet and row hierarchy', async () => {
  const frames = [
    panel.replace('    109 button', '109 button'),
    panel.replace('    109 button', '    78 outline (selected)\n    109 button'),
    panel.replace('                        81', '                    95 row\n                        81'),
    panel.replace('    109 button', '    100 outline (selected)\n    109 button'),
  ]
  for (const frame of frames) {
    const ui = await replay(file, frame)
    ui.context.photo = path
    await ui.run(selection)
    expect(ui.outputs).toEqual(['Selection not confirmed'])
  }
})
