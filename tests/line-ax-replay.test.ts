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
 109 button Open, ID: OKButton`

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
  console.info(`${task}: ${Buffer.byteLength(frame)} → ${Buffer.byteLength(emitted)} байт, 1 вывод`)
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
  const old = sample.replace('Value: Example', 'Value: AX-OLD')
  const shown = focus(sample, 19)
  const ui = await replay(find, old, focus(old, 19), empty, shown, shown.replace('26 button', '86 button'), compact)
  await ui.run(search, keepSearch)
  expect(ui.outputs).toEqual([hit])
  expect(ui.actions).toEqual([['click', 19], ['key', 'super+a'], ['paste', 'Example']])
  expect(ui.reads()).toBe(4)
  sizes(find, shown, ui.outputs)
  await ui.run(choose)
  expect(ui.actions.at(-1)).toEqual(['click', 86])
  expect(ui.outputs.at(-1)).toEqual({ открыт: true })
  expect(ui.reads()).toBe(6)
})

test('phrase search exposes only matching chat indices, then only matching messages', async () => {
  const frame = sample.replace('Value: Example', 'Value: hello').replace('32 button', `27 button сообщение, 2, Закрыть список, Secondary Actions: Raise
28 row Secondary Actions: Raise
29 button Secondary Actions: Raise, AX-OTHER, hello, 20:10
30 row Secondary Actions: Raise
31 button Secondary Actions: Raise, Example & Co, AX-PREVIEW, 20:10
32 button`)
  const ui = await replay(find, focus(frame, 19), frame, frame, withHello)
  await ui.run(search.replace("'Example'", "'hello'").replace("'Чаты'", "'сообщение'"), keepSearch)
  expect(ui.outputs).toEqual([{ group: 'сообщение', count: 2, candidates: [31], complete: true }])
  sizes('Фраза', frame, ui.outputs)
  await ui.run(choose)
  expect(ui.actions.at(-1)).toEqual(['click', 31])
  expect(ui.outputs.at(-1)).toEqual({ открыт: true })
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
  expect(ui.outputs).toEqual(Array(2).fill({ status: 'проверь поле и фокус' }))
})

test('quoted empty result matches its own query only and stops after two immediate retries', async () => {
  const ui = await replay(find, focus(sample, 19), empty, empty, empty, empty.replace("'example'", "'other'"))
  await ui.run(search)
  expect(ui.outputs).toEqual([{ status: 'результатов не найдено' }])
  expect(ui.actions).toEqual([['key', 'super+a'], ['paste', 'Example']])
  expect(ui.reads()).toBe(4)
  expect(await ui.run("return lineSearch(await lineAX(), 'Example', 'Example & Co')"))
    .toEqual({ status: 'группа не подтверждена' })
})

test('opening refuses stale, partial, ambiguous, unrelated and cross-group results', async () => {
  const frames = [
    sample.replace('Value: Example', 'Value: other'),
    sample.replace('Чаты, 1', 'Чаты, 2'),
    duplicate,
    sample.replace('Example & Co, превью', 'Example & Company, AX-OTHER'),
    sample.replace('25 row', '21 button сообщение, 1, Закрыть список\n25 row'),
  ]
  const ui = await replay(find, ...frames, duplicate)
  Object.assign(ui.context, { chat: name, group: 'Чаты', query: 'Example', found: hit })
  for (let i = 0; i < frames.length; i++) await ui.run(choose)
  expect(ui.actions).toEqual([])
  expect(ui.outputs).toEqual(Array(frames.length).fill({ открыт: false }))
  expect(await ui.run('return lineSearch(await lineAX(), query, chat)'))
    .toEqual({ ...hit, count: 2, candidates: [26, 28] })
})

test('matching sidebar entry does not confirm the wrong right pane', async () => {
  const ui = await replay(find, sample, wrong)
  Object.assign(ui.context, { chat: name, group: 'Чаты', query: 'Example', found: hit })
  await ui.run(choose)
  expect(ui.actions).toEqual([['click', 26]])
  expect(ui.outputs).toEqual([{ открыт: false }])
})

test('opening requires a unique result in the inspected group before refreshing', async () => {
  const ui = await replay(find)
  for (const found of [{ status: 'нет' }, { ...hit, complete: false }, { ...hit, candidates: [26, 28] }]) {
    ui.context.found = found
    await ui.run(choose)
  }
  expect(ui.outputs).toEqual(Array(3).fill({ открыт: false }))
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
  sizes(read, frame, ui.outputs)
  await ui.run(history)
  expect(ui.outputs[1]).toEqual([{ date, text: greeting }])
})

test('history fails closed on the wrong chat, ambiguous header or list, and missing composer', async () => {
  const frames = [wrong, sample + '\n' + wrong, sample.replace('39 list', '20 list\n39 list'), sample.split('46 text')[0]]
  const ui = await replay(read, ...frames)
  ui.context.chat = name
  for (let i = 0; i < frames.length; i++) await ui.run(history)
  expect(ui.outputs).toEqual(Array(frames.length).fill('проверь чат и список'))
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
  expect(ui.outputs.slice(1)).toEqual(['добавлены ранние строки', 'без изменений'])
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
    expect(result.status).not.toBe('добавлены ранние строки')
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
  sizes(fill, populated, ui.outputs)
})

test('draft checks the new index after focus, and rejects changed text or header after paste', async () => {
  for (const after of [populated, populated.replaceAll(thai, thai + '!'), wrong, focus(populated, 19)]) {
    const ui = await replay(fill, focus(compact, 19), sample.replaceAll('46 text', '90 text'), after)
    ui.context.chat = name
    await ui.run(draft)
    expect(ui.actions).toEqual([['click', 46], ['paste', thai]])
    expect(ui.outputs).toEqual([after === populated ? { chat: name, draft: thai } : 'проверь чат, фокус и черновик'])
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
  expect(ui.outputs).toEqual(Array(frames.length).fill('проверь чат, фокус и черновик'))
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
  expect(ui.outputs).toEqual([{ photo: path, фокус: true }])
  await ui.run(selection)
  expect(ui.actions).toEqual([['setValue', 3, path]])
  expect(ui.outputs[1]).toEqual({ выбран: path })
  sizes('Файл', panel, ui.outputs.slice(1))
})

test('photo stops on a missing sheet, wrong path or lost focus', async () => {
  const ui = await replay(file, panel, goTo, focus(goTo, 3), goTo, focus(entered, 1))
  for (let attempt = 0; attempt < 3; attempt++) await ui.run(photo)
  expect(ui.actions).toEqual(Array(2).fill(['setValue', 3, path]))
  expect(ui.outputs).toEqual(Array(3).fill('проверь путь и фокус'))
})

test('selection rejects duplicate, partial, wrong, malformed or unconfirmed paths', async () => {
  const frames = [
    panel.replace('open-panel', 'GoToWindow'),
    panel.replace('/private/tmp/', '/other/'),
    panel.replace('Value: sample', 'Value: other'),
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
  expect(ui.outputs).toEqual(Array(frames.length).fill('выбор не подтверждён'))
  expect(ui.actions).toEqual([])
})
