import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createContext, runInContext } from 'node:vm'

const skill = process.env.LINE_REPLAY_SKILL_DIR ?? join(import.meta.dir, '../.apm/skills/line')
const source = readFileSync(join(skill, 'scripts/ax.js'), 'utf8')
const markdown = readFileSync(join(skill, 'SKILL.md'), 'utf8')
const [open, search, history, photo] = Array.from(markdown.matchAll(/```js\n([\s\S]*?)\n```/g), match => match[1])

const query = 'text field (settable) Поиск чатов и сообщений'
const draft = 'text entry area (settable) Введите текст'
const pathField = 'text field (settable) ID: PathTextField'
const name = 'Example & Co'
const date = '4 апреля 2026 г.'
const greeting = 'Example & Co, สวัสดีครับ, 20:37'
const reply = 'Исходящее, 20:44, Прочтено'
const attachment = 'ФОТО, sample.jpg, 20:45'

function ax(offset: number, rows: string[], focused?: string) {
  return [
    ...rows.map((row, index) => `  ${offset + index} ${row}`),
    ...(focused ? [`The focused UI element is ${offset + rows.indexOf(focused)} ${focused}`] : []),
  ].join('\n')
}

function room(title: string, rows: string[], value = '') {
  return [
    `button ${title}, Secondary Actions: Raise`,
    'button Выкл. звук чата',
    'button Открыть в отдельном окне',
    'button Поиск чатов',
    'button Еще',
    'list',
    ...rows.flatMap(row => ['row', row]),
    'column',
    `${draft}, Value: ${value}`,
    'button Выбрать файл',
  ]
}

function sidebar(value: string) {
  return [
    'radio button Чаты, 8',
    `${query}, Value: ${value}`,
    ...Array.from({ length: 8 }, (_, index) => `button AX-NEIGHBOR-${index}, synthetic preview, 20:00`),
  ]
}

async function replay(...frames: string[]) {
  const actions: unknown[][] = []
  const outputs: unknown[] = []
  let snapshots = 0
  let delays = 0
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
  }
  const context = createContext({
    cua: { getApp: async (appName: string) => {
      expect(appName).toBe('LINE')
      return lineApp
    } },
    nodeRepl: { write: (value: unknown) => outputs.push(value) },
    setTimeout: (callback: () => void, ms: number) => {
      expect(ms).toBe(250)
      delays++
      callback()
    },
  })
  const run = (code: string) => runInContext(`(async () => { ${code}\n })()`, context)
  expect(open).toBe("var lineApp = await cua.getApp('LINE')")
  context.lineApp = await run(`${open}\nreturn lineApp`)
  runInContext(source, context)
  return { run, context, actions, outputs, reads: () => snapshots, delays: () => delays }
}

test('search snippet focuses a fresh index, waits for results, and writes once without unrelated rows', async () => {
  const old = sidebar('предыдущий запрос')
  const newQuery = `${query}, Value: ${name}`
  const loading = ax(300, [newQuery, 'text Value: Результатов не найдено'], newQuery)
  const shown = ax(700, [
    ...sidebar(name),
    'button Чаты, 2, Закрыть список',
    'button Example &amp; Co, AX-PREVIEW, 20:45',
    'button AX-NEIGHBOR, AX-PREVIEW, 20:10',
    'button сообщение, 5, Закрыть список',
    'button AX-NEIGHBOR, AX-PREVIEW, 20:05',
    ...room('AX-UNRELATED', ['text Value: AX-PRIVATE']),
  ], newQuery)
  const ui = await replay(ax(100, old), ax(200, old, old[1]), loading, loading, shown)
  await ui.run(search)
  expect(ui.outputs).toEqual([{ status: 'группы найдены', чаты: 2, сообщения: 5, candidates: [711] }])
  expect(ui.actions).toEqual([['click', 101], ['key', 'super+a'], ['paste', name]])
  expect(ui.delays()).toBe(1)
  expect(ui.reads()).toBe(5)
  const emitted = JSON.stringify(ui.outputs[0])
  expect(emitted).not.toContain('AX-')
  console.info(`Поиск: ${Buffer.byteLength(shown)} → ${Buffer.byteLength(emitted)} байт, 1 вывод`)
})

test('search does not paste after an unsuccessful focus change', async () => {
  const rows = sidebar('старый запрос')
  const ui = await replay(ax(100, rows), ax(200, rows, rows[0]))
  await ui.run(search)
  expect(ui.actions).toEqual([['click', 101]])
  expect(ui.outputs).toEqual([{ status: 'проверь поле и фокус' }])
})

test('search hides old results when the field no longer equals the request', async () => {
  const rows = [`${query}, Value: иной запрос`, 'button Чаты, 1, Закрыть список', 'button AX-NEIGHBOR, preview']
  const ui = await replay(ax(100, rows))
  expect(await ui.run(`return lineSearch(await lineAX(), 'нужный запрос', 'AX-NEIGHBOR')`))
    .toEqual({ status: 'запрос не подтверждён' })
})

test('search reports ambiguous chat candidates without printing names or previews', async () => {
  const ui = await replay(ax(100, [
    `${query}, Value: ${name}`,
    'button Чаты, 2, Закрыть список, Secondary Actions: Raise',
    'button Example &amp; Co, AX-PREVIEW-1, 20:45',
    'button Example &amp; Co, AX-PREVIEW-2, 20:46',
    'button сообщение, 5, Закрыть список',
  ]))
  expect(await ui.run(`return lineSearch(await lineAX(), '${name}', '${name}')`))
    .toEqual({ status: 'группы найдены', чаты: 2, сообщения: 5, candidates: [102, 103] })
  expect(ui.actions).toEqual([])
})

test('search stops polling after two retries when there are no results', async () => {
  const field = `${query}, Value: ${name}`
  const rows = [field, 'text Value: Результатов не найдено, Secondary Actions: Raise']
  const frame = ax(100, rows, field)
  const ui = await replay(frame, frame, frame, frame, frame)
  await ui.run(search)
  expect(ui.delays()).toBe(2)
  expect(ui.reads()).toBe(5)
  expect(ui.outputs).toEqual([{ status: 'результатов не найдено' }])
  expect(ui.actions).toEqual([['key', 'super+a'], ['paste', name]])
})

test('history snippet scopes latest rows to the exact chat and preserves Thai, date and photo', async () => {
  const frame = ax(100, [
    ...sidebar(''),
    ...room('Example &amp; Co', [
      `text Value: ${date}, Secondary Actions: Raise`,
      `text Value: ${greeting}, Secondary Actions: Raise`,
      `text Secondary Actions: Raise, Value: ${reply}`,
      `text Value: ${attachment}`,
      'text Value: Невозможно расшифровать (Letter Sealing)',
    ], 'AX-DRAFT'),
  ])
  const ui = await replay(frame)
  ui.context.chat = name
  await ui.run(history)
  expect(ui.outputs).toEqual([[
    { date, text: greeting }, { date, text: reply }, { date, text: attachment }, { date, gap: true },
  ]])
  const emitted = JSON.stringify(ui.outputs[0])
  expect(emitted).not.toContain('AX-')
  console.info(`История: ${Buffer.byteLength(frame)} → ${Buffer.byteLength(emitted)} байт, 1 вывод`)
})

test('history snippet refuses a wrong chat and ambiguous right pane', async () => {
  const wrong = room('AX-NEIGHBOR', ['text Value: AX-PRIVATE'])
  const expected = room('Example &amp; Co', [`text Value: ${greeting}`])
  const ui = await replay(ax(100, wrong), ax(200, [...expected, ...wrong]))
  ui.context.chat = name
  await ui.run(history)
  await ui.run(history)
  expect(ui.outputs).toEqual(Array(2).fill({ status: 'проверь заголовок и список чата' }))
})

test('history carries the date from an older viewport across an overlap and keeps repeated messages', async () => {
  const recent = room('Example &amp; Co', [`text Value: ${greeting}`, `text Value: ${reply}`])
  const older = room('Example &amp; Co', [
    `text Value: ${date}`,
    `text Value: ${reply}`,
    `text Value: ${greeting}`,
  ])
  const ui = await replay(ax(100, recent), ax(200, older), ax(300, older))
  expect(await ui.run(`
    var current = linePage(await lineAX(), '${name}')
    var merged = lineOlder(current, linePage(await lineAX(), '${name}'))
    var ended = lineOlder(merged.history, linePage(await lineAX(), '${name}'))
    return [merged.status, ended.status, lineLast(ended.history, 3)]
  `)).toEqual([
    'добавлены ранние строки', 'без изменений',
    [{ date, text: reply }, { date, text: greeting }, { date, text: reply }],
  ])
})

test('history refuses absent and ambiguous overlaps and leaves unobserved dates empty', async () => {
  const repeated = { text: greeting }
  const current = [repeated, repeated, { text: reply }]
  const ui = await replay()
  Object.assign(ui.context, { repeated, current })
  expect(await ui.run(`return [
    lineOlder(current, [{ text: 'другая страница' }]).status,
    lineOlder(current, [{ text: 'раньше' }, repeated, repeated]).status,
    lineLast(current, 1),
  ]`)).toEqual(['стык не подтверждён', 'стык не подтверждён', [{ date: null, text: reply }]])
})

test('existing drafts and drafts in the wrong chat are protected', async () => {
  const existing = room('Example &amp; Co', [], 'существующий черновик')
  const wrong = room('AX-NEIGHBOR', [])
  const ui = await replay(ax(100, existing, existing.at(-2)), ax(200, wrong, wrong.at(-2)))
  const command = `return linePaste(ax => lineDraftField(ax, '${name}'), '${greeting}')`
  expect(await ui.run(command)).toBe(false)
  expect(await ui.run(command)).toBe(false)
  expect(ui.actions).toEqual([])
})

test('draft puts Thai in the verified empty composer without sending', async () => {
  const before = room('Example &amp; Co', [])
  const after = room('Example &amp; Co', [], greeting)
  const ui = await replay(ax(100, before), ax(200, before, before.at(-2)), ax(300, after, after.at(-2)))
  expect(await ui.run(`return linePaste(ax => lineDraftField(ax, '${name}'), '${greeting}')`)).toBe(true)
  expect(ui.actions).toEqual([['click', 107], ['paste', greeting]])
})

test('photo snippet sets the live GoToWindow field and never confirms the dialog', async () => {
  const entered = 'text field (settable) Value: /tmp/sample.jpg, ID: PathTextField'
  const ui = await replay(
    ax(300, ['sheet open-panel', 'sheet GoToWindow', pathField]),
    ax(400, ['sheet open-panel', 'sheet GoToWindow', entered], entered),
  )
  await ui.run(photo)
  expect(ui.actions).toEqual([['setValue', 302, '/tmp/sample.jpg']])
  expect(ui.outputs).toEqual([{ путьПодтверждён: true }])
})

test('photo snippet stops if the sheet is missing, the path is wrong or the field lost focus', async () => {
  const wrong = `${pathField}, Value: /tmp/other.jpg`
  const expected = `${pathField}, Value: /tmp/sample.jpg`
  const goTo = 'sheet GoToWindow'
  const ui = await replay(
    ax(100, ['sheet open-panel', pathField]),
    ax(200, [goTo, pathField]),
    ax(300, [goTo, wrong], wrong),
    ax(400, [goTo, pathField]),
    ax(500, [goTo, expected], goTo),
  )
  for (let attempt = 0; attempt < 3; attempt++) await ui.run(photo)
  expect(ui.actions).toEqual([['setValue', 201, '/tmp/sample.jpg'], ['setValue', 401, '/tmp/sample.jpg']])
  expect(ui.outputs).toEqual(Array(3).fill({ путьПодтверждён: false }))
})
