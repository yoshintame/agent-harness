var lineOnly = (rows, test) => {
  const hits = rows.filter(test)
  return hits.length === 1 ? hits[0] : null
}

var lineAX = async () => {
  const raw = await lineApp.getAXState({ emit: false, disableDiffing: true })
  const rows = [], invalid = { rows: [] }
  const ids = new Map()
  let last, focus, summary
  for (const line of raw.replace(/\r?\n$/, '').split(/\r?\n/)) {
    const hit = line.match(/^([ \t]*)(?:- )?(The focused UI element is )?(\d+) (.+)$/)
    const multiline = /^text (?:entry area|Value:|Secondary Actions:)/.test(last?.text)
    const role = /^(?:text|button|row|cell|column|list|sheet|window|group|radio button|scroll area|image|table|link)\b/
    if (!hit || (multiline && !hit[2] && !role.test(hit[4]))) {
      if (multiline) last.text += '\n' + line
      continue
    }
    const [, indent, focused, number, text] = hit
    const id = +number
    last = { id, text, depth: indent.length }
    if (focused) {
      if (focus) return invalid
      focus = last
    } else if (ids.has(id)) {
      const original = ids.get(id)
      if (summary || text !== 'row (selected)' || original.text !== text ||
          last.depth >= original.depth || rows.at(-1)?.text !== 'button Open, ID: OKButton') return invalid
      summary = true
    } else {
      ids.set(id, last)
      rows.push(last)
    }
  }
  if (focus && ids.get(focus.id)?.text !== focus.text) return invalid
  for (const row of rows) row.text = row.text.replace(/, Secondary Actions: Raise$/, '')
  return { rows, focus: focus?.id }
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
  return target && ax.focus === target.id ? ax : null
}

var lineDraft = async (name, text) => {
  if (!text || /\r/.test(text)) return false
  const empty = 'text entry area (settable) Введите текст'
  const field = ax => lineDraftField(ax, name)
  const ready = await lineFocus(ax => {
    const row = field(ax)
    return row?.text === empty || row?.text === empty + ', Value: ' ? row : null
  })
  if (!ready) return false
  await lineApp.paste(text)
  const ax = await lineAX()
  const row = field(ax)
  return !!row && ax.focus === row.id &&
    [empty + ', ', 'text entry area (settable) '].some(prefix => row.text === prefix + 'Value: ' + text)
}

var lineQuery = ax => lineOnly(ax.rows, row =>
  /^text field \(settable\) Поиск чатов и сообщений(?:,|$)/.test(row.text))

var lineList = (ax, group) => {
  const field = lineQuery(ax)
  if (!field) return {}
  const end = ax.rows.indexOf(lineHeader(ax))
  const rows = ax.rows.slice(ax.rows.indexOf(field) + 1, end < 0 ? undefined : end)
  const heading = row => lineButton(row)?.match(/^(.+), ([\d \u00a0\u202f]+), Закрыть список$/)
  const start = lineOnly(rows, row => heading(row)?.[1] === group)
  if (!start) return { rows }
  const count = Number(heading(start)[2].replace(/\s/g, ''))
  const items = []
  for (const row of rows.slice(rows.indexOf(start) + 1)) {
    if (heading(row)) break
    if (/^row\b/.test(row.text)) continue
    if (!lineButton(row)) break
    items.push(row)
  }
  return { count, items, signature: JSON.stringify(items.map(row => row.text)) }
}

var lineSearch = (ax, query, name, group = 'Чаты', list = lineList(ax, group)) => {
  if (!query || lineQuery(ax)?.text.match(/, Value: (.*)$/)?.[1] !== query) return { status: 'Query not confirmed' }
  if (!list.items) {
    const empty = list.rows.some(row =>
      row.text.toLowerCase() === "text value: '" + query.toLowerCase() + "' результатов не найдено.")
    return { status: empty ? 'No results' : 'Group not confirmed' }
  }
  const { items, count } = list
  const candidates = items.filter(row => {
    const label = lineButton(row)
    return name && (label === name || label.startsWith(name + ', '))
  }).map(row => row.id)
  return { group, count, candidates, complete: items.length === count }
}

var lineChecked = null

var lineFind = async (query, name, group = 'Чаты') => {
  lineChecked = null
  const before = await lineFocus(lineQuery)
  if (!before || !query) return { status: 'Check field and focus' }
  const previous = lineList(before, group).signature
  await lineApp.pressKey('super+a')
  await lineApp.paste(query)
  for (let retry = 0; ; retry++) {
    const ax = await lineAX()
    const list = lineList(ax, group)
    const found = list.items && list.signature === previous
      ? { status: 'Results not refreshed' }
      : lineSearch(ax, query, name, group, list)
    if (found.complete && found.candidates.length) {
      if (found.candidates.length === 1) lineChecked = { found, query, name, group, signature: list.signature }
      return found
    }
    if (retry === 2) return found
  }
}

var lineOpen = async found => {
  if (!lineChecked || found !== lineChecked.found) return false
  const { query, name, group, signature } = lineChecked
  lineChecked = null
  const ax = await lineAX()
  const list = lineList(ax, group)
  const result = lineSearch(ax, query, name, group, list)
  const header = lineHeader(ax)
  if (!header && ax.rows.some(row => /^text entry area\b/.test(row.text))) return false
  if (signature !== list.signature || !result.complete || result.candidates.length !== 1 ||
      lineButton(header) === name) return false
  await lineApp.click(result.candidates[0])
  const after = await lineAX()
  if (lineButton(lineHeader(after)) !== name) return false
  if (group === 'Чаты') return true
  return !!linePage(after, name)?.some(row => {
    if (!row.text || row.truncated) return false
    const text = row.text.replace(/, \d{1,2}:\d{2}(?:, .*)?$/, '')
    const body = text.startsWith(name + ', ') ? text.slice(name.length + 2) : text
    return body.includes(query)
  })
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
    const value = text.match(/^text (?:Secondary Actions: Raise, )?Value: (.+)$/s)?.[1]
    if (!value || /Letter Sealing|Невозможно расшифровать/iu.test(value)) page.push({ gap: true })
    else if (/^(\d{1,2} [а-яё]+ \d{4} г\.|Сегодня|Вчера)$/iu.test(value)) page.push({ date: value })
    else if (/…|\.{3}|\[truncated\]/i.test(value) || !/\b\d{1,2}:\d{2}(?:, .*)?$/.test(value)) {
      page.push({ text: value, truncated: true })
    } else page.push({ text: value })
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
  if (!current || !older) return stop('Chat not confirmed')
  const before = older.map(row => JSON.stringify(row))
  const after = current.map(row => JSON.stringify(row))
  if (before.every((row, i) => row === after[i])) return stop('No change')
  const overlaps = []
  for (let size = 1; size <= Math.min(before.length, after.length); size++) {
    const part = before.slice(-size)
    if (part.every((row, i) => row === after[i])) overlaps.push(size)
  }
  const size = overlaps[0]
  const anchor = older.slice(-size)
  const key = before.slice(-size).join('\n')
  if (overlaps.length !== 1 || !anchor.some(row => row.text) || anchor.some(row => row.gap || row.truncated) ||
      new Set(before.slice(-size)).size < 2 || before.slice(0, -1).join('\n').includes(key) ||
      after.slice(1).join('\n').includes(key)) return stop('Overlap not confirmed')
  return { status: 'Earlier rows added', history: older.slice(0, -size).concat(current) }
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
  const ok = lineOnly(controls, row => /\bID: OKButton(?:,|$)/.test(row.text))
  const selected = row => /^[\w ]+ \([^)]*\bselected\b/.test(row.text)
  const item = lineOnly(controls, row => row.text === 'row (selected)')
  if (!item || ok?.text !== 'button Open, ID: OKButton') return false
  if (controls.slice(0, controls.indexOf(ok) + 1).some(row => row.depth <= sheet.depth)) return false
  if (controls.indexOf(item) >= controls.indexOf(ok) || ok.depth > item.depth) return false
  const inside = []
  for (const row of controls.slice(controls.indexOf(item) + 1)) {
    if (row.depth <= item.depth) break
    if (/^row\b/.test(row.text)) return false
    inside.push(row)
  }
  if (controls.some(row => selected(row) && row !== item && !inside.includes(row))) return false
  const file = lineOnly(inside, row => /\bURL: /.test(row.text))
  if (!file || inside.some(row => selected(row) && row !== file && row.text !== 'cell (selected)')) return false
  const url = file.text.match(/^text field \(selected, settable\) URL: file:\/\/(\/[^,?#]*), Value: (.+), Secondary Actions: Open Finder item$/)
  try {
    return !!url && decodeURIComponent(url[1]) === path && url[2] === path.split('/').pop()
  } catch {
    return false
  }
}
