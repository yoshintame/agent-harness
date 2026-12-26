var lineOnly = (rows, test) => {
  const hits = rows.filter(test)
  return hits.length === 1 ? hits[0] : null
}

var lineAX = async () => {
  const raw = await lineApp.getAXState({ emit: false, disableDiffing: true })
  const rows = Array.from(raw.matchAll(/^[ \t]*(?:- )?(\d+) (.+)$/gm), ([, id, text]) =>
    ({ id: +id, text: text.replace(/, Secondary Actions: Raise$/, '') }))
  const focused = [...raw.matchAll(/^[ \t]*The focused UI element is (\d+) (.+)$/gm)]
  if (!focused.length) return { rows, focus: null }
  const [, id, text] = focused[0]
  const row = lineOnly(rows, row => row.id === +id)
  if (focused.length !== 1 || row?.text !== text.replace(/, Secondary Actions: Raise$/, '')) return { rows: [] }
  return { rows, focus: row.id }
}

var lineButton = row => row?.text.match(/^button (?:Secondary Actions: Raise, )?(.+)$/)?.[1].replaceAll('&amp;', '&')

var lineHeader = ({ rows }) => lineOnly(rows, (row, i) => {
  if (!lineButton(row) || !/^(Вкл|Выкл)\. звук чата$/.test(lineButton(rows[i + 1]))) return false
  if (lineButton(rows[i + 2]) !== 'Открыть в отдельном окне' || lineButton(rows[i + 3]) !== 'Поиск чатов') return false
  let next = i + 4
  for (const label of ['Звонок', 'Заметки']) if (lineButton(rows[next]) === label) next++
  return lineButton(rows[next]) === 'Еще'
})

var lineDraftField = (ax, name) => {
  const header = lineHeader(ax)
  if (!name || lineButton(header) !== name) return null
  return lineOnly(ax.rows.slice(ax.rows.indexOf(header) + 1), row => /^text entry area\b/.test(row.text))
}

var lineFocus = async field => {
  let ax = await lineAX()
  let target = field(ax)
  if (target && ax.focus !== target.id) {
    await lineApp.click(target.id)
    ax = await lineAX()
    target = field(ax)
  }
  return target && ax.focus === target.id ? target : null
}

var lineDraft = async (name, text) => {
  if (!text || /[\r\n]/.test(text)) return false
  const empty = 'text entry area (settable) Введите текст'
  const field = ax => lineDraftField(ax, name)
  const target = await lineFocus(ax => {
    const row = field(ax)
    return row?.text === empty || row?.text === empty + ', Value: ' ? row : null
  })
  if (!target) return false
  await lineApp.paste(text)
  const ax = await lineAX()
  const row = field(ax)
  return !!row && ax.focus === row.id &&
    [empty + ', ', 'text entry area (settable) '].some(prefix => row.text === prefix + 'Value: ' + text)
}

var lineQuery = ax => lineOnly(ax.rows, row =>
  /^text field \(settable\) Поиск чатов и сообщений(?:,|$)/.test(row.text))

var lineSearch = (ax, query, name, group = 'Чаты') => {
  const field = lineQuery(ax)
  if (!query || field?.text.match(/, Value: (.*)$/)?.[1] !== query) return { status: 'запрос не подтверждён' }
  const end = ax.rows.indexOf(lineHeader(ax))
  const rows = ax.rows.slice(ax.rows.indexOf(field) + 1, end < 0 ? undefined : end)
  const heading = row => lineButton(row)?.match(/^(.+), ([\d \u00a0\u202f]+), Закрыть список$/)
  const start = lineOnly(rows, row => heading(row)?.[1] === group)
  if (!start) {
    const empty = rows.some(row =>
      row.text.toLowerCase() === "text value: '" + query.toLowerCase() + "' результатов не найдено." ||
      row.text === 'text Value: Результатов не найдено')
    return { status: empty ? 'результатов не найдено' : 'группа не подтверждена' }
  }
  const count = Number(heading(start)[2].replace(/\s/g, ''))
  const candidates = []
  let seen = 0
  for (const row of rows.slice(rows.indexOf(start) + 1)) {
    if (seen === count || heading(row)) break
    if (/^row\b/.test(row.text)) continue
    const label = lineButton(row)
    if (!label) break
    seen++
    if (name && (label === name || label.startsWith(name + ', '))) candidates.push(row.id)
  }
  return { group, count, candidates, complete: seen === count }
}

var lineFind = async (query, name, group) => {
  const field = await lineFocus(lineQuery)
  if (!field || !query) return { status: 'проверь поле и фокус' }
  await lineApp.pressKey('super+a')
  await lineApp.paste(query)
  for (let retry = 0; ; retry++) {
    const result = lineSearch(await lineAX(), query, name, group)
    if (retry === 2 || (result.complete && result.candidates.length)) return result
  }
}

var lineOpen = async (query, name, group) => {
  const result = lineSearch(await lineAX(), query, name, group)
  if (!result.complete || result.candidates.length !== 1) return false
  await lineApp.click(result.candidates[0])
  return lineButton(lineHeader(await lineAX())) === name
}

var linePage = (ax, name) => {
  const field = lineDraftField(ax, name)
  if (!field) return null
  const pane = ax.rows.slice(ax.rows.indexOf(lineHeader(ax)), ax.rows.indexOf(field))
  const list = lineOnly(pane, row => /^list\b/.test(row.text))
  if (!list) return null
  const page = []
  let inRow = false
  for (const { text } of pane.slice(pane.indexOf(list) + 1)) {
    if (/^column\b/.test(text)) break
    if (/^row\b/.test(text)) inRow = true
    if (!inRow || !text.startsWith('text ')) continue
    const value = text.match(/^text (?:Secondary Actions: Raise, )?Value: (.+)$/)?.[1]
    if (!value || /Letter Sealing|Невозможно расшифровать/iu.test(value)) page.push({ gap: true })
    else if (/^(\d{1,2} [а-яё]+ \d{4} г\.|Сегодня|Вчера)$/iu.test(value)) page.push({ date: value })
    else page.push({ text: value })
  }
  return page
}

var lineLast = (history, count, phrase = '') => {
  if (!history || !Number.isSafeInteger(count) || count < 1) return []
  let date = null
  return history.flatMap(row => {
    if (row.date) date = row.date
    else if (!phrase || row.text?.includes(phrase)) return [{ date, ...row }]
    return []
  }).slice(-count)
}

var lineOlder = (current, older) => {
  const stop = status => ({ status, history: current })
  if (!current || !older) return stop('чат не подтверждён')
  const before = older.map(row => JSON.stringify(row))
  const after = current.map(row => JSON.stringify(row))
  if (before.every((row, i) => row === after[i])) return stop('без изменений')
  const overlaps = []
  for (let size = 1; size <= Math.min(before.length, after.length); size++) {
    const part = before.slice(-size)
    if (part.every((row, i) => row === after[i])) overlaps.push(size)
  }
  const size = overlaps[0]
  const anchor = older.slice(-size)
  const key = before.slice(-size).join('\n')
  if (overlaps.length !== 1 || !anchor.some(row => row.text) || anchor.some(row => row.gap) ||
      new Set(before.slice(-size)).size < 2 || before.slice(0, -1).join('\n').includes(key) ||
      after.slice(1).join('\n').includes(key)) return stop('стык не подтверждён')
  return { status: 'добавлены ранние строки', history: older.slice(0, -size).concat(current) }
}

var linePathField = ({ rows }) => {
  const sheet = lineOnly(rows, row => /^sheet\b.*\bGoToWindow\b/.test(row.text))
  if (!sheet) return null
  const controls = rows.slice(rows.indexOf(sheet) + 1)
  const end = controls.findIndex(row => /^sheet\b/.test(row.text))
  return lineOnly(end < 0 ? controls : controls.slice(0, end), row =>
    /^text field \(settable\) .*?\bID: PathTextField(?:,|$)/.test(row.text))
}

var lineSetPath = async path => {
  const field = linePathField(await lineAX())
  if (!field || !path.startsWith('/')) return false
  await lineApp.setValue(field.id, path)
  const ax = await lineAX()
  const target = linePathField(ax)
  return !!target && ax.focus === target.id &&
    target.text === 'text field (settable) Value: ' + path + ', ID: PathTextField'
}

var lineSelected = ({ rows }, path) => {
  const sheet = lineOnly(rows, row => /^sheet\b/.test(row.text))
  if (!sheet?.text.endsWith(', ID: open-panel') || !path.startsWith('/')) return false
  const controls = rows.slice(rows.indexOf(sheet) + 1)
  const selected = controls.filter(row => /^[\w ]+ \([^)]*\bselected\b/.test(row.text))
  if (selected.length !== 3 || selected[0].text !== 'row (selected)' || selected[1].text !== 'cell (selected)') return false
  const url = selected[2].text.match(/^text field \(selected, settable\) URL: file:\/\/(\/[^,]*), Value: (.+), Secondary Actions: Open Finder item$/)
  try {
    return !!url && decodeURIComponent(url[1]) === path && url[2] === path.split('/').pop() &&
      !!lineOnly(controls, row => row.text === 'button Open, ID: OKButton')
  } catch {
    return false
  }
}
