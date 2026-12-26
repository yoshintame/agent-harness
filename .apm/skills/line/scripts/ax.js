var lineAX = async () => {
  const raw = await lineApp.getAXState({ emit: false, disableDiffing: true })
  const rows = raw.split(/\r?\n/).flatMap(line => {
    const match = line.match(/^\s*(?:- )?(\d+) (.+)$/)
    return match ? [{ id: Number(match[1]), text: match[2] }] : []
  })
  const focus = raw.match(/^\s*The focused UI element is (\d+)\b/m)
  return { rows, focus: focus ? Number(focus[1]) : null }
}

var lineOnly = (rows, match) => {
  const found = rows.filter(match)
  return found.length === 1 ? found[0] : null
}

var lineClean = text => text.replace(/, Secondary Actions: Raise$/, '')
var lineButton = row => row?.text.startsWith('button ')
  ? lineClean(row.text.slice(7)).replaceAll('&amp;', '&')
  : null
var lineValue = row => lineClean(row?.text ?? '').match(/\bValue: ?(.*)$/)?.[1] ?? null
var lineQuery = ax => lineOnly(ax.rows, row =>
  /^text field \(settable\) Поиск чатов и сообщений(?:,|$)/.test(row.text))

var lineHeader = ({ rows }) => {
  const starts = rows.flatMap((row, index) => (
    lineButton(rows[index - 1]) &&
    /^(?:Вкл\.|Выкл\.) звук чата$/.test(lineButton(row) ?? '') &&
    lineButton(rows[index + 1]) === 'Открыть в отдельном окне' &&
    lineButton(rows[index + 2]) === 'Поиск чатов' &&
    lineButton(rows[index + 3]) === 'Еще'
  ) ? [index - 1] : [])
  return starts.length === 1 ? starts[0] : null
}

var lineSearch = (ax, query, name) => {
  const field = lineQuery(ax)
  if (!field || !query || lineValue(field) !== query) return { status: 'запрос не подтверждён' }
  const left = ax.rows.slice(0, lineHeader(ax) ?? ax.rows.length)
  const rows = left.slice(left.indexOf(field) + 1)
  const groups = Object.fromEntries(['Чаты', 'сообщение'].map(group => {
    const heading = lineOnly(rows, row =>
      lineButton(row)?.match(/^(Чаты|сообщение), ([\d\u00a0\u202f ]+), Закрыть список$/)?.[1] === group)
    const count = heading
      ? Number(lineButton(heading).split(', ')[1].replace(/\s/g, ''))
      : null
    return [group, { heading, count }]
  }))
  const chats = groups.Чаты
  const candidates = []
  if (chats.heading && name) {
    const start = rows.indexOf(chats.heading) + 1
    for (const row of rows.slice(start, start + chats.count)) {
      const label = lineButton(row)
      if (!label || label.endsWith(', Закрыть список')) break
      if (label === name || label.startsWith(name + ', ')) candidates.push(row.id)
    }
  }
  if (Object.values(groups).some(group => group.heading)) {
    return { status: 'группы найдены', чаты: chats.count, сообщения: groups.сообщение.count, candidates }
  }
  const empty = rows.some(row =>
    /^(?:text (?:Value: )?)?Результатов не найдено$/.test(lineClean(row.text)))
  return { status: empty ? 'результатов не найдено' : 'результаты ещё не видны' }
}

var linePoll = async (read, ready) => {
  let result = read(await lineAX())
  for (let retry = 0; retry < 2 && !ready(result); retry++) {
    await new Promise(resolve => setTimeout(resolve, 250))
    result = read(await lineAX())
  }
  return result
}

var lineDraftField = (ax, name) => {
  const header = lineHeader(ax)
  if (header === null || lineButton(ax.rows[header]) !== name) return null
  return lineOnly(ax.rows.slice(header + 5), row =>
    /^text entry area \(settable\) Введите текст(?:,|$)/.test(row.text))
}

var linePaste = async (field, value, replace = false) => {
  let ax = await lineAX()
  let target = field(ax)
  if (!target) return false
  if (ax.focus !== target.id) {
    await lineApp.click(target.id)
    ax = await lineAX()
    target = field(ax)
  }
  if (!target || ax.focus !== target.id || (!replace && lineValue(target) !== '')) return false
  if (replace) await lineApp.pressKey('super+a')
  await lineApp.paste(value)
  ax = await lineAX()
  target = field(ax)
  return !!target && ax.focus === target.id && lineValue(target) === value
}

var linePage = (ax, name) => {
  const field = lineDraftField(ax, name)
  if (!field) return null
  const pane = ax.rows.slice(lineHeader(ax) + 5, ax.rows.indexOf(field))
  const list = lineOnly(pane, row => /^list(?:,|$)/.test(row.text))
  if (!list) return null
  const page = []
  let inRow = false
  for (const row of pane.slice(pane.indexOf(list) + 1)) {
    if (/^column(?:,|$)/.test(row.text)) break
    if (/^row(?:,|$)/.test(row.text)) inRow = true
    if (!inRow || !/^text\b/.test(row.text)) continue
    const value = lineClean(row.text).match(/^text(?: Secondary Actions: Raise,)? Value: ?(.*)$/)?.[1]
      ?? lineClean(row.text).match(/^text ((?:Letter Sealing|Невозможно расшифровать).*)$/iu)?.[1]
    if (!value) continue
    if (/^(?:\d{1,2} [а-яё]+ \d{4} г\.|Сегодня|Вчера)$/iu.test(value)) page.push({ date: value })
    else if (/Letter Sealing|Невозможно расшифровать/iu.test(value)) page.push({ gap: true })
    else page.push({ text: value })
  }
  return page
}

var lineOlder = (current, older) => {
  if (!older) return { status: 'чат не подтверждён', history: current }
  const before = older.map(row => JSON.stringify(row))
  const after = current.map(row => JSON.stringify(row))
  if (before.length === after.length && before.every((row, index) => row === after[index])) {
    return { status: 'без изменений', history: current }
  }
  const overlaps = []
  for (let size = 1; size <= Math.min(before.length, after.length); size++) {
    const suffix = before.slice(-size)
    if (suffix.every((row, index) => row === after[index]) && older.slice(-size).some(row => row.text)) {
      overlaps.push(size)
    }
  }
  if (overlaps.length !== 1) return { status: 'стык не подтверждён', history: current }
  if (older.length === overlaps[0]) return { status: 'без изменений', history: current }
  return { status: 'добавлены ранние строки', history: older.slice(0, -overlaps[0]).concat(current) }
}

var lineLast = (history, count) => {
  if (!history || !Number.isSafeInteger(count) || count < 1) return []
  let date = null
  return history.flatMap(row => {
    if (!row.date) return [{ date, ...row }]
    date = row.date
    return []
  }).slice(-count)
}

var linePathField = ({ rows }) => {
  const sheet = lineOnly(rows, row => /^sheet\b.*\bGoToWindow\b/.test(row.text))
  if (!sheet) return null
  const controls = rows.slice(rows.indexOf(sheet) + 1)
  const end = controls.findIndex(row => /^sheet\b/.test(row.text))
  return lineOnly(end < 0 ? controls : controls.slice(0, end), row =>
    /^text field\b.*\bID: PathTextField(?:,|$)/.test(row.text))
}

var linePathMatches = (ax, path) => {
  const field = linePathField(ax)
  if (!field || ax.focus !== field.id) return false
  const text = lineClean(field.text).replace(/, ID: PathTextField$/, '')
  return lineValue({ text }) === path
}

var lineSetPath = async path => {
  if (typeof path !== 'string' || !path.startsWith('/')) return false
  const field = linePathField(await lineAX())
  if (!field) return false
  await lineApp.setValue(field.id, path)
  return linePathMatches(await lineAX(), path)
}
