import { EditorState } from '@codemirror/state'
import { EditorView, panels, runScopeHandlers } from '@codemirror/view'
import {
  closeSearchPanel, findNext, findPrevious, getSearchQuery, replaceAll, replaceNext,
  search, SearchQuery, selectMatches, setSearchQuery
} from '@codemirror/search'

// Keep the panel outside the synchronized scrollers. Only one pane owns it at a time.
export function paneSearch() {
  const topContainer = document.getElementById('searchHost')
  let active
  return label => [
    panels({ topContainer }),
    EditorState.allowMultipleSelections.of(true),
    search({ createPanel(view) {
      if (active && active !== view) closeSearchPanel(active)
      active = view
      return findPanel(view, label)
    } })
  ]
}

function findPanel(view, label) {
  const dom = document.getElementById('findTemplate').content.firstElementChild.cloneNode(true)
  const fields = Object.fromEntries([...dom.querySelectorAll('[name]')].map(el => [el.name, el]))
  const input = fields.search
  const replacement = fields.replace.closest('.find-row')
  const modes = ['caseSensitive', 'wholeWord', 'regexp']
  const count = dom.querySelector('.find-count')
  const scope = dom.querySelector('.find-scope')
  scope.textContent = scope.title = label
  input.setAttribute('aria-label', 'Найти в колонке «' + label + '»')
  fields.expand.hidden = view.state.readOnly
  for (const button of dom.querySelectorAll('button')) button.setAttribute('aria-label', button.title)

  let query = getSearchQuery(view.state)
  let matches = []
  let limited = false
  function render(rescan = true) {
    if (input.value !== query.search) input.value = query.search
    if (fields.replace.value !== query.replace) fields.replace.value = query.replace
    if (!rescan) return
    for (const mode of modes) fields[mode].setAttribute('aria-pressed', query[mode])
    const invalid = Boolean(query.search && !query.valid)
    input.setAttribute('aria-invalid', invalid)
    count.classList.toggle('error', invalid)
    matches = []
    limited = false
    if (query.valid) {
      // Cap the counter, never CodeMirror navigation. Don't retain regexp input buffers.
      for (const { from, to } of query.getCursor(view.state)) {
        if (matches.length === 10000) {
          limited = true
          break
        }
        matches.push({ from, to })
      }
    }
    for (const button of [fields.prev, fields.next, fields.replaceNext, fields.replaceAll]) {
      button.disabled = !matches.length
    }
    // CodeMirror's selectMatches accepts at most 1000 ranges.
    fields.select.disabled = !matches.length || matches.length > 1000
    fields.select.title = matches.length > 1000 ? 'Выделение ограничено 1 000 совпадениями' : 'Выделить все совпадения'
    position()
  }
  function position() {
    const { from, to } = view.state.selection.main
    const index = matches.findIndex(m => m.from === from && m.to === to)
    const total = matches.length + (limited ? '+' : '')
    if (!query.search) count.textContent = ''
    else if (!query.valid) count.textContent = 'Ошибка RegExp'
    else if (!matches.length) count.textContent = 'Не найдено'
    else count.textContent = index < 0 ? total : (index + 1) + ' / ' + total
  }
  function commit(changes, reveal = true) {
    const next = new SearchQuery({ ...query, ...changes })
    if (query.eq(next)) return
    view.dispatch({ effects: setSearchQuery.of(next) })
    if (!reveal || !matches.length) return
    const start = view.state.selection.main.from
    const match = matches.find(m => m.from >= start) ?? matches[0]
    view.dispatch({
      selection: { anchor: match.from, head: match.to },
      effects: EditorView.scrollIntoView(match.from, { y: 'nearest' }),
      userEvent: 'select.search'
    })
  }
  input.oninput = () => commit({ search: input.value })
  fields.replace.oninput = () => commit({ replace: fields.replace.value }, false)
  for (const mode of modes) fields[mode].onclick = () => {
    commit({ [mode]: !query[mode] })
    input.focus()
  }
  fields.expand.onclick = () => {
    replacement.hidden = !replacement.hidden
    fields.expand.setAttribute('aria-expanded', !replacement.hidden)
    if (replacement.hidden) input.focus()
    else fields.replace.select()
  }
  fields.close.onclick = () => closeSearchPanel(view)
  fields.prev.onclick = () => findPrevious(view)
  fields.next.onclick = () => findNext(view)
  fields.select.onclick = () => {
    if (selectMatches(view)) view.focus()
  }
  fields.replaceNext.onclick = () => replaceNext(view)
  fields.replaceAll.onclick = () => replaceAll(view)
  dom.onkeydown = event => {
    if (event.isComposing) return
    if ((event.ctrlKey || event.metaKey) && event.code === 'KeyF') input.select()
    else if (event.altKey && !event.ctrlKey && !event.metaKey && event.code === 'KeyR') fields.regexp.click()
    else if (event.key === 'Enter' && event.target === input) (event.shiftKey ? fields.prev : fields.next).click()
    else if (event.key === 'Enter' && event.target === fields.replace) fields.replaceNext.click()
    else if (!runScopeHandlers(view, event, 'search-panel')) return
    event.preventDefault()
    event.stopPropagation()
  }

  render()
  return {
    dom, top: true,
    mount() { input.select() },
    update(update) {
      const current = getSearchQuery(update.state)
      if (update.docChanged || current !== query) {
        const rescan = update.docChanged || current.search !== query.search || modes.some(mode => current[mode] !== query[mode])
        query = current
        render(rescan)
      } else if (update.selectionSet) position()
    }
  }
}
