import { Comparison } from './comparison.mjs'
import { followTypography } from './typography.mjs'
import { navigationKeys, preferences, sourceClickBinding } from './preferences.mjs'
import { eventShortcut, matchesSourceClick } from '../shortcut.mjs'
import { decide, dirtyDrafts, draftsFor, initialDraft, isDirty, manualEdit, nextPending, normalize, rows, takeLines, toggleSkip } from '../src/draft.mjs'

const ui = Object.fromEntries([...document.querySelectorAll('[id]')].map(node => [node.id, node]))
const areas = { staged: 'Staged', unstaged: 'Unstaged', untracked: 'Untracked', conflicts: 'Conflicts' }
const compact = matchMedia('(max-width: 700px)')
let sidebar = false
let token
let queuedSelection
let draftTimer
const draftCaches = new Map()
let drafts = new Map()
const collapsed = new Set()
const areaOrder = Object.keys(areas)
const key = file => file.area + ':' + file.path
let workspace
let current
let review
let comparison
let session
let busy = false
let openingSource = false
let pendingLists = 0
let pendingReviews = 0
let currentStamp = ''
let generation = 0
let folded = false
let lastEdit = 0
let stale = false
let lineHeight
let navigation
let sourceClick = sourceClickBinding()

function applyNavigation(settings) {
  navigation = navigationKeys(settings)
  ui.editorName.textContent = settings?.treeEditor === 'source' ? 'Orca · Source' : 'Solid Syntax'
  const binding = sourceClickBinding(settings)
  if (binding.key !== sourceClick.key) {
    sourceClick = binding
    if (workspace) renderTree()
  }
  const f4 = navigation.next !== 'F4' && navigation.prev !== 'F4'
  ui.source.title = 'Открыть рабочий файл в редакторе Orca' + (f4 ? ' · F4' : '')
  if (f4) ui.source.setAttribute('aria-keyshortcuts', 'F4')
  else ui.source.removeAttribute('aria-keyshortcuts')
  for (const id of ['next', 'prev']) {
    ui[id].title = ui[id].getAttribute('aria-label') + ' · ' + navigation[id]
  }
}

function applyFont({ family, size, weight, height, treeFont }) {
  const style = document.body.style
  document.body.classList.toggle('tree-font', treeFont)
  style.setProperty('--code-family', family)
  style.setProperty('--code-size', size + 'px')
  style.setProperty('--code-weight', weight)
  style.setProperty('--row-height', height + 'px')
  lineHeight = height
  comparison?.reflow(height, session.draft, folded)
}

function node(tag, className, text) {
  const item = document.createElement(tag)
  item.className = className
  if (text) item.textContent = text
  return item
}

function notice(message = '', error = false) {
  ui.notice.hidden = !message
  ui.notice.textContent = message
  ui.notice.classList.toggle('error', error)
}

function request(method, data = {}) {
  if (method === 'list') return orca.plugin.request(method, token ? { ...data, token } : data)
  return orca.plugin.request(method, { workspaceId: workspace.workspaceId, root: workspace.root, ...data })
}

function reportDrafts(preparingStage = false) {
  clearTimeout(draftTimer)
  const files = Array.from(dirtyDrafts(draftCaches), ({ root, path }) => ({ root, path }))
  if (files.length) draftTimer = setTimeout(reportDrafts, 30_000)
  request('drafts', { files, preparingStage }).catch(error => notice(error.message, true))
}

async function openSource(file, position) {
  if (busy || openingSource || !file || file.unsupportedPath) return
  const origin = workspace
  openingSource = true
  ui.source.disabled = true
  try {
    const result = await request('source', { path: file.path, area: file.area, ...(position && { position }) })
    if (result?.fallback && origin.root === workspace?.root) notice(result.fallback)
  } catch (error) {
    if (origin.workspaceId === workspace?.workspaceId && origin.root === workspace.root) notice(error.message, true)
  } finally {
    openingSource = false
    ui.source.disabled = busy
  }
}

function hideFileMenu() {
  if (ui.fileMenu.matches(':popover-open')) ui.fileMenu.hidePopover()
}

function showFileMenu(event, pick, file) {
  hideFileMenu()
  const menu = ui.fileMenu
  const box = pick.getBoundingClientRect()
  const x = event.button === 2 ? event.clientX : box.left
  ui.quickClick.textContent = sourceClick.label
  ui.openEditor.onclick = () => {
    hideFileMenu()
    if (pick.isConnected) openSource(file)
  }
  menu.onbeforetoggle = e => {
    pick.setAttribute('aria-expanded', String(e.newState === 'open'))
  }
  menu.showPopover()
  const y = box.bottom + menu.offsetHeight + 6 <= innerHeight ? box.bottom + 2 : box.top - menu.offsetHeight - 2
  menu.style.left = Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4)) + 'px'
  menu.style.top = Math.max(4, y) + 'px'
  ui.openEditor.focus({ preventScroll: true })
}

window.addEventListener('blur', hideFileMenu)
window.addEventListener('resize', hideFileMenu)
ui.files.addEventListener('scroll', hideFileMenu)
ui.fileMenu.onfocusout = hideFileMenu

async function openTab(file) {
  if (busy) return
  busy = true
  notice()
  renderTree()
  controls()
  try {
    const result = await request('open', { path: file.path, area: file.area })
    if (result.fallback) notice(result.fallback)
    current = file
  } catch (error) {
    notice(error.message, true)
  } finally {
    busy = false
    renderTree()
    controls()
  }
}

function switchButton(area, files, bulk = false) {
  const staged = area === 'staged'
  const button = node('button', bulk ? 'bulk' : 'switch', staged ? '−' : '+')
  button.title = (staged ? 'Убрать из Staged' : 'Добавить в Staged') + (bulk ? ' все показанные файлы' : ' · ' + files[0].path)
  button.setAttribute('aria-label', button.title)
  button.disabled = busy || files.some(f => f.unsupportedPath)
  button.onclick = event => {
    event.preventDefault()
    event.stopPropagation()
    changeFiles(area, files)
  }
  return button
}

function lineCounts({ added, removed }) {
  const counts = node('span', 'line-counts')
  counts.title = 'Добавлено строк: ' + added + ', удалено: ' + removed
  counts.setAttribute('aria-label', counts.title)
  counts.append(node('span', added ? 'added' : '', '+' + added), node('span', removed ? 'removed' : '', '−' + removed))
  return counts
}

function folder(parent, id, label, files) {
  const details = node('details', files ? 'group' : 'folder')
  details.open = Boolean(ui.filter.value) || !collapsed.has(id)
  const summary = node('summary', '')
  summary.append(node('span', 'label', label))
  if (files) {
    details.dataset.area = id
    summary.append(node('small', '', String(files.length)))
    if (id !== 'conflicts') {
      if (files.some(f => f.lines) && files.every(f => f.lines || f.binary)) {
        const total = { added: 0, removed: 0 }
        for (const { lines } of files) {
          if (!lines) continue
          total.added += lines.added
          total.removed += lines.removed
        }
        summary.append(lineCounts(total))
      }
      summary.append(switchButton(id, files, true))
    }
  }
  details.ontoggle = () => {
    if (!details.isConnected || ui.filter.value) return
    if (details.open) collapsed.delete(id)
    else collapsed.add(id)
  }
  details.append(summary)
  parent.append(details)
  return details
}

function renderTree() {
  hideFileMenu()
  const filter = ui.filter.value.toLowerCase()
  const focused = document.activeElement?.closest('.file')?.dataset.key
  const files = workspace.files.filter(f => f.path.toLowerCase().includes(filter))
  const tree = document.createDocumentFragment()
  const gestures = [sourceClick.label, 'Ctrl/⌘ + ЛКМ', 'F4'].filter(Boolean).join(', ')
  for (const [area, label] of Object.entries(areas)) {
    const group = files.filter(f => f.area === area)
    if (!group.length) continue
    const root = folder(tree, area, label, group)
    const folders = new Map()
    for (const file of group) {
      const parts = file.path.split('/')
      const name = parts.pop()
      let parent = root
      let path = area
      for (const part of parts) {
        path += '/' + part
        if (!folders.has(path)) folders.set(path, folder(parent, path, part))
        parent = folders.get(path)
      }
      const row = node('div', 'file')
      row.dataset.key = key(file)
      const active = current && key(file) === key(current)
      row.classList.toggle('active', Boolean(active))
      const pick = node('button', 'pick')
      pick.title = file.unsupportedPath ? 'Имя файла не в UTF-8' : file.path + ' · ПКМ — меню · В редактор — ' + gestures
      pick.setAttribute('aria-haspopup', 'menu')
      pick.setAttribute('aria-expanded', 'false')
      pick.disabled = busy || file.unsupportedPath
      pick.setAttribute('aria-current', String(Boolean(active)))
      const kind = node('span', 'kind', file.kind)
      kind.dataset.kind = file.kind
      pick.append(kind, node('span', 'label', name))
      if (drafts.get(key(file))?.dirty) pick.append(node('span', 'dirty', '●'))
      if (file.lines) pick.append(lineCounts(file.lines))
      else if (!file.conflict) {
        const mark = node('span', 'line-counts', file.binary ? 'Бин.' : '—')
        mark.title = file.binary ? 'Двоичный файл' : 'Статистика строк недоступна'
        pick.append(mark)
      }
      pick.oncontextmenu = event => {
        if (pick.disabled) return
        event.preventDefault()
        event.stopPropagation()
        if (matchesSourceClick(event, sourceClick.key)) {
          hideFileMenu()
          return openSource(file)
        }
        showFileMenu(event, pick, file)
      }
      pick.onclick = event => {
        if (event.ctrlKey || event.metaKey) return openSource(file)
        if (sidebar) return openTab(file)
        if (compact.matches) ui.layout.classList.add('collapsed')
        if (!active) openFile(file)
      }
      if (!sidebar) pick.ondblclick = () => ui.layout.classList.add('collapsed')
      pick.onkeydown = event => {
        if (event.key === 'F4' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
          event.preventDefault()
          if (!event.repeat) openSource(file)
        }
        if (event.code === 'Space' && !file.conflict) {
          event.preventDefault()
          changeFiles(area, [file])
        }
      }
      row.append(pick)
      if (!file.conflict) row.append(switchButton(area, [file]))
      parent.append(row)
    }
  }
  if (!files.length) tree.append(node('small', '', filter ? 'Файлы не найдены' : 'Нет изменений'))
  if (workspace.total > workspace.files.length) tree.append(node('small', '', 'Показано ' + workspace.files.length + ' из ' + workspace.total))
  ui.files.replaceChildren(tree)
  if (focused) [...ui.files.querySelectorAll('.file')].find(row => row.dataset.key === focused)?.firstChild.focus()
}

function showProgress({ blocks, pending, skipped }) {
  const total = blocks.size
  const left = pending.length
  ui.progress.hidden = !total
  if (!total) return
  const label = left ? `Осталось ${left} из ${total}` : `Готово ${total} из ${total}`
  if (ui.progressLabel.textContent !== label) ui.progressLabel.textContent = label
  ui.progress.classList.toggle('complete', !left)
  ui.progress.title = (current.conflict ? 'Конфликты' : 'Блоки изменений') + ` · Обработано ${total - left} из ${total}`
  if (skipped.size) ui.progress.title += ` · Пропущено: ${skipped.size}`
  // Show individual blocks while there is room, then switch to a continuous bar.
  ui.meter.classList.toggle('continuous', total > 24)
  if (total > 24) {
    ui.meter.style.setProperty('--taken', (100 * (total - left - skipped.size) / total) + '%')
    ui.meter.style.setProperty('--completed', (100 * (total - left) / total) + '%')
    ui.meter.replaceChildren()
  } else {
    const segments = []
    for (const [index, block] of blocks) {
      const segment = node('span', skipped.has(index) ? 'skipped' : block.done ? 'finished' : '')
      segment.classList.toggle('current', index === comparison.active)
      segments.push(segment)
    }
    ui.meter.replaceChildren(...segments)
  }
}

function controls() {
  ui.refresh.disabled = busy
  ui.toolbar.hidden = !comparison
  ui.panes.hidden = !comparison
  ui.reviewFooter.hidden = !comparison
  ui.empty.hidden = Boolean(comparison)
  if (!comparison) return
  const merge = current.conflict
  const dirty = session.dirty
  const remaining = comparison.progress.pending.length
  const index = comparison.active
  ui.filename.textContent = ui.filename.title = current.path
  showProgress(comparison.progress)
  ui.summary.hidden = !dirty && !stale
  ui.summary.textContent = stale ? 'Черновик устарел' : 'Черновик'
  ui.apply.textContent = busy ? 'Запись…' : merge ? 'Решено' : current.area === 'staged' ? 'Убрать из staged' : 'В staged'
  updateApplyControls()
  ui.undo.disabled = busy || !session.undo.length
  ui.redo.disabled = busy || !session.redo.length
  ui.reset.disabled = busy || !(dirty || stale || comparison.progress.skipped.size)
  ui.prev.disabled = ui.next.disabled = busy || !remaining
  ui.close.disabled = busy
  ui.source.disabled = busy || openingSource
  ui.resolve.hidden = !merge || index < 0
  ui.resolve.textContent = session.draft.decisions[index]?.done ? '✓ Разобран' : 'Отметить решённым'
  ui.resolve.setAttribute('aria-pressed', String(Boolean(session.draft.decisions[index]?.done)))
  ui.selection.hidden = merge || !comparison.selection
  ui.metadata.disabled = busy
  ui.resolve.disabled = busy
  ui.selection.disabled = busy
  ui.mode.hidden = !review.metadata
  ui.mode.lastElementChild.textContent = review.metadataLabel
  ui.metadata.checked = session.draft.metadata
  ui.fold.setAttribute('aria-pressed', String(folded))
  ui.panes.inert = busy
  ui.searchHost.inert = busy
}

function showDraft() {
  const wasDirty = session.dirty
  session.dirty = isDirty(review, session.draft)
  if (session.dirty || session.redo.length || session.undo.length) drafts.set(key(current), session)
  else drafts.delete(key(current))
  if (Boolean(wasDirty) !== session.dirty) {
    reportDrafts(session.dirty && current.area !== 'staged')
    renderTree()
  }
  comparison.draw(session.draft, folded)
  controls()
}

function update(draft, typing = false) {
  if (busy) return
  const now = Date.now()
  if (!typing || now - lastEdit > 500) {
    session.undo.push(session.draft)
    if (session.undo.length > 100) session.undo.shift()
  }
  session.redo = []
  lastEdit = typing ? now : 0
  session.draft = draft
  showDraft()
}

function history(from, to) {
  if (!session?.[from].length || busy) return
  lastEdit = 0
  session[to].push(session.draft)
  session.draft = session[from].pop()
  showDraft()
}

function takeSelection() {
  const { pane, from, to } = comparison.selection
  let draft = session.draft
  for (const [i, section] of review.sections.entries()) {
    const start = pane.starts[i]
    if (!section.block || from >= pane.starts[i + 1] || to <= start) continue
    const selected = pane.values[i]
    const first = selected.slice(0, Math.max(0, from - start)).split('\n').length - 1
    const end = rows(selected.slice(0, to - start)).length
    draft = takeLines(draft, i, normalize(section.right), first, end, pane === comparison.result)
  }
  if (draft !== session.draft) update(draft)
}

const actions = {
  controls,
  source(position) { openSource(current, position) },
  edit(changes, doc) {
    const active = session
    const draft = manualEdit(review.sections, session.draft, changes, doc)
    // CodeMirror forbids dispatching during its own update listener.
    queueMicrotask(() => { if (active === session) update(draft, true) })
  },
  take(index, revert) {
    const values = session.draft.values.slice()
    const block = review.sections[index]
    values[index] = normalize(revert ? block.result : block.right)
    comparison.cursorPane = null
    comparison.active = index
    const decisions = session.draft.decisions.slice()
    decisions[index] = {}
    update({ ...session.draft, values, decisions })
  },
  skip(index) {
    comparison.cursorPane = null
    comparison.active = index
    update(toggleSkip(session.draft, index))
  },
  decide(index, side, accept) {
    const draft = decide(review, session.draft, index, side, accept)
    if (draft === session.draft) return
    comparison.cursorPane = null
    comparison.active = index
    update(draft)
  }
}

function jump(direction) {
  if (!comparison) return
  const target = nextPending(comparison.progress.pending, comparison.active, direction)
  if (target === undefined) return
  comparison.jump(target)
  controls()
}

function clear() {
  comparison?.destroy()
  comparison = null
  session = null
  lastEdit = 0
  stale = false
  controls()
}

const staleMessage = 'Файл изменился. Скопируйте нужные правки и сбросьте устаревший черновик.'

async function openFile(file, message = '', background = false) {
  if (busy) return
  const id = ++generation
  if (!background) {
    clear()
    notice(message)
    ui.empty.textContent = file ? 'Загрузка…' : workspace.files.length ? 'Выберите файл' : 'Нет изменений'
  }
  current = file
  renderTree()
  if (!file) {
    if (compact.matches) ui.layout.classList.remove('collapsed')
    return
  }
  pendingReviews++
  try {
    const latest = await request('review', { path: file.path, area: file.area })
    if (id !== generation) return
    currentStamp = latest?.stamp ?? ''
    if (background) {
      // Check after the await: the user may have started typing during the read.
      if (session && (session.dirty || review.revision === latest?.revision)) {
        const changed = review.revision !== latest?.revision
        if (stale !== changed) {
          stale = changed
          notice(stale ? staleMessage : '', stale)
          controls()
        }
        return
      }
      clear()
      notice()
    }
    let saved = drafts.get(key(file))
    if (saved && !saved.dirty && saved.review.revision !== latest?.revision) {
      drafts.delete(key(file))
      saved = null
    }
    stale = Boolean(saved && saved.review.revision !== latest?.revision)
    review = saved?.review ?? latest
    if (!review?.sections) {
      ui.empty.textContent = review?.message || 'Изменения устарели. Обновите список.'
      return
    }
    session = saved ?? { review, draft: initialDraft(review), undo: [], redo: [] }
    ui.panes.hidden = false
    comparison = new Comparison(ui.panes, review, session.draft, actions, lineHeight)
    showDraft()
    if (stale) notice(staleMessage, true)
    const opened = comparison
    requestAnimationFrame(() => {
      if (opened === comparison && opened.active >= 0) opened.jump(opened.active)
    })
  } catch (error) {
    if (id === generation) {
      if (background && session) {
        stale = true
        notice(error.message, true)
        controls()
        return
      }
      clear()
      ui.empty.textContent = error.message
    }
  } finally {
    pendingReviews--
  }
}

async function refresh(target = current, message = '', poll = false, force = false) {
  if (busy) return
  let id = poll ? generation : ++generation
  pendingLists++
  try {
    const params = {}
    if (poll && workspace) {
      const { workspaceId, cwd, treeId, gitState } = workspace
      params.ifChanged = { workspaceId, cwd, treeId, gitState }
      if (sidebar) params.watch = true
      if (force) params.force = true
      if (!sidebar && current) {
        params.ifChanged.current = { path: current.path, area: current.area, stamp: currentStamp,
          focused: document.hasFocus() && !document.hidden && !stale }
      }
    }
    const result = await request('list', params)
    if (!result || id !== generation || busy) return
    if (poll) id = ++generation
    const switched = workspace?.workspaceId !== result.workspaceId || workspace?.root !== result.root
    const moved = workspace?.cwd !== result.cwd
    if (switched) {
      if (!sidebar) drafts = draftsFor(draftCaches, result)
      ui.filter.value = ''
      collapsed.clear()
      collapsed.add('staged')
      target = result.selection
    }
    workspace = result
    // Keep an externally removed or fully staged draft available for copying.
    const liveKeys = new Set(workspace.files.map(key))
    for (const [id, cached] of drafts) {
      if (liveKeys.has(id)) continue
      if (cached.dirty) workspace.files.push(cached.review.file)
      else drafts.delete(id)
    }
    workspace.files.sort((a, b) => areaOrder.indexOf(a.area) - areaOrder.indexOf(b.area)
      || a.path.localeCompare(b.path))
    ui.repository.hidden = false
    ui.root.textContent = workspace.root
    ui.root.title = workspace.terminal ? 'Репозиторий активного терминала' : 'Репозиторий рабочего пространства'
    ui.cwd.hidden = workspace.cwd === workspace.root
    ui.cwd.textContent = 'Каталог · ' + workspace.cwd
    ui.branch.textContent = workspace.branch
    ui.branch.title = ui.branch.textContent
    const files = workspace.files.filter(f => !f.unsupportedPath)
    const found = target && files.find(f => key(f) === key(target))
    if (sidebar) {
      current = found
      notice(message)
      renderTree()
      return
    }
    if (poll && !switched && found) {
      if (moved || result.reviewChanged || !liveKeys.has(key(found))) await openFile(found, '', true)
      else {
        current = found
        renderTree()
        if (comparison) updateApplyControls()
      }
      return
    }
    if (target?.token && !found) {
      await openFile(null, 'Выбранного изменения больше нет. Обновите список в боковой панели.')
      return
    }
    if (target?.token) ui.layout.classList.add('collapsed')
    const movedFile = poll && !switched && target && files.find(f => f.path === target.path)
    await openFile(found || movedFile || files.find(file => !collapsed.has(file.area)) || files[0], message)
  } catch (error) {
    if (id !== generation) return
    if (sidebar) {
      ui.repository.hidden = true
      ui.branch.textContent = ''
      ui.files.textContent = ''
      current = null
      workspace = null
      notice(error.message, true)
    } else if (!workspace) {
      ui.empty.textContent = error.message
      ui.layout.classList.add('collapsed')
    } else notice(error.message, true)
  } finally {
    pendingLists--
  }
}

function following() {
  if (!current) return
  const active = key(current)
  const index = workspace.files.findIndex(file => key(file) === active)
  if (index >= 0) return workspace.files.find((file, i) => i > index && !file.unsupportedPath)
}

function stageNextFile() {
  if (!current.conflict && current.area !== 'staged') return following()
}

function updateApplyControls() {
  const next = stageNextFile()
  const pending = comparison.progress.pending.length
  const advancing = next && ui.nextFile.checked
  ui.nextFileOption.hidden = !next
  ui.nextFile.disabled = busy || !next
  ui.nextFileOption.title = next ? 'После записи в Staged открыть ' + next.path : 'Дальше файлов нет'
  ui.apply.disabled = busy || stale || (current.conflict ? pending > 0 : !session.dirty || (advancing && pending > 0))
  if (busy) ui.apply.title = 'Идёт запись в индекс'
  else if (stale) ui.apply.title = 'Черновик устарел. Обновите diff перед записью.'
  else if ((advancing || current.conflict) && pending > 0) ui.apply.title = 'Разберите оставшиеся блоки'
  else if (!current.conflict && !session.dirty) ui.apply.title = 'В черновике нет изменений для индекса'
  else ui.apply.title = 'Применить · Ctrl+Enter'
}

async function save(operation, target, message) {
  if (busy) return
  let success = false
  busy = true
  ++generation
  // Don't rebuild hundreds of rows before the worker can hide the diff.
  ui.files.inert = true
  controls()
  try {
    const result = await operation()
    if (result?.warning) message = result.warning
    success = true
    if (!sidebar) reportDrafts()
    // The old revision is no longer valid, even if reloading the list fails.
    clear()
    ui.empty.textContent = 'Обновление…'
  } catch (error) {
    if (error.code === 'conflict' && session) stale = true
    notice(error.message, true)
  } finally {
    busy = false
    ui.files.inert = false
    renderTree()
    controls()
  }
  const next = queuedSelection
  queuedSelection = null
  if (success || next) await refresh(next ?? target, success ? message : ui.notice.textContent)
}

async function changeFiles(area, files) {
  const paths = new Set(files.map(f => f.path))
  if ([...dirtyDrafts(draftCaches)].some(d => d.root === workspace.root && paths.has(d.path))) {
    notice('Для файла есть черновик. Примените или сбросьте его перед операцией со всем файлом.', true)
    return
  }
  await save(async () => {
    const result = await request('files', { area, paths: [...paths] })
    for (const file of files) drafts.delete(key(file))
    return result
  }, current, area === 'staged' ? 'Изменения убраны из staged.' : 'Изменения добавлены в staged.')
}

async function apply() {
  if (ui.apply.disabled || !session) return
  const next = ui.nextFile.checked ? stageNextFile() : undefined
  const target = current.conflict ? following() : next ?? current
  if ([...dirtyDrafts(draftCaches)].some(d =>
    d.root === workspace.root && d.session !== session && d.path === current.path)) {
    notice('Есть черновик этого файла в другой группе или рабочем пространстве. Сбросьте один из двух черновиков.', true)
    return
  }
  const { values, decisions, metadata, remove } = session.draft
  const common = { path: current.path, area: current.area, revision: review.revision }
  // The worker reconstructs these sections from the verified revision. Even
  // large files fit in one request unless the user wrote a lot of custom text.
  const compact = !current.conflict && current.area !== 'staged'
  const draft = JSON.stringify({
    values: compact ? values.map((value, i) => {
      const section = review.sections[i]
      if (value === normalize(section.result)) return false
      if (value === normalize(section.right)) return true
      return value
    }) : values,
    resolved: current.conflict ? decisions.map(d => Boolean(d.done)) : undefined,
    metadata, remove
  })
  await save(async () => {
    const small = draft.length <= 8000
    if (!small) {
      for (let offset = 0; offset < draft.length; offset += 8000) {
        await request('draft.part', { revision: common.revision, offset, part: draft.slice(offset, offset + 8000) })
      }
    }
    const operation = { ...common, keepOpen: Boolean(next) }
    const result = await request('apply', small ? { ...operation, draft } : { ...operation, length: draft.length })
    drafts.delete(key(current))
    return result
  }, target, current.conflict ? 'Конфликт решён.' : 'Индекс обновлён.')
}

ui.tree.onclick = () => ui.layout.classList.toggle('collapsed')
ui.back.onclick = () => ui.layout.classList.remove('collapsed')
ui.filter.oninput = () => { if (workspace) renderTree() }
ui.refresh.onclick = () => refresh()
ui.apply.onclick = apply
ui.nextFile.onchange = updateApplyControls
ui.source.onclick = () => openSource(current, comparison?.sourcePosition())
ui.undo.onclick = () => history('undo', 'redo')
ui.redo.onclick = () => history('redo', 'undo')
ui.reset.onclick = () => {
  if (stale) {
    drafts.delete(key(current))
    reportDrafts()
    refresh()
  } else update(initialDraft(review))
}
ui.metadata.onchange = () => update({ ...session.draft, metadata: ui.metadata.checked })
ui.selection.onclick = takeSelection
ui.resolve.onclick = () => {
  const index = comparison.active
  const decisions = session.draft.decisions.slice()
  decisions[index] = { ...decisions[index], done: !decisions[index].done }
  update({ ...session.draft, decisions })
}
ui.prev.onclick = () => jump(-1)
ui.next.onclick = () => jump(1)
ui.fold.onclick = () => {
  folded = !folded
  comparison.expanded.clear()
  showDraft()
}
ui.close.onclick = () => openFile(following())
const navigationPressed = new Set()
window.addEventListener('blur', () => navigationPressed.clear())
document.addEventListener('keyup', event => {
  // Don't let the caret position undo a jump, even if a modifier was released first.
  if (navigationPressed.delete(event.code || event.key)) event.stopPropagation()
}, true)
document.addEventListener('keydown', event => {
  if (ui.fileMenu.matches(':popover-open')) return
  if (!comparison || busy || ui.preferences.open || event.target.closest('input,textarea,select,.find-panel')) return
  if (event.key === 'F4' && event.target.closest('.pick')) return
  const mod = event.ctrlKey || event.metaKey
  if (mod && event.code === 'KeyF' && folded) ui.fold.click()
  const chord = eventShortcut(event)
  if (chord === navigation.next || chord === navigation.prev) {
    navigationPressed.add(event.code || event.key)
    jump(chord === navigation.prev ? -1 : 1)
  } else if (chord === 'F4') {
    if (!event.repeat) ui.source.click()
  } else if (mod && event.key === 'Enter') apply()
  else if (mod && event.code === 'KeyZ') event.shiftKey ? ui.redo.click() : ui.undo.click()
  else if (mod && event.code === 'KeyY') ui.redo.click()
  else return
  event.preventDefault()
  event.stopPropagation()
}, true)

async function start() {
  // Some Orca builds expose document.get() in both frames. In a panel it
  // can wait forever because there is no editor document to deliver.
  sidebar = await orca.plugin.request('surface') === 'panel'
  if (orca.settings) preferences(orca.settings, ui)
  followTypography(orca, (font, settings) => {
    ui.panes.dataset.buttons = settings?.blockButtonPosition ?? 'gutter'
    applyFont(font)
    applyNavigation(settings)
  })
  if (sidebar) {
    document.body.classList.add('sidebar')
    ui.filter.before(ui.notice)
    ui.files.textContent = 'Чтение изменений…'
    orca.plugin.on('stage.failed', ({ workspaceId, root, path, message }) => {
      if (workspace?.workspaceId === workspaceId && workspace.root === root) {
        notice(`Не удалось добавить ${path} в Staged. ${message}`, true)
      }
    })
  } else {
    const doc = await orca.document.get()
    if (doc.content.text?.startsWith('selective-stage:')) token = doc.content.text
    orca.plugin.on('floating.check', ({ id, token: expected, focused }) => {
      if (token !== expected || !token || document.hidden) return
      if (focused && (!document.hasFocus() || queuedSelection || ui.preferences.open || !busy)) return
      return orca.plugin.request('floating.ready', { id, token }).catch(() => {})
    })
    window.addEventListener('blur', () => {
      if (token) orca.plugin.request('floating.blur').catch(() => {})
    })
    window.addEventListener('pagehide', () => {
      if (workspace) request('drafts', { files: [] }).catch(() => {})
    })
    orca.plugin.on('selected', selection => {
      if (!token || selection.token !== token) return
      if (busy) queuedSelection = selection
      else refresh(selection)
    })
  }
  orca.plugin.on('index.changed', ({ workspaceId, root, source, staged }) => {
    if (workspace?.workspaceId !== workspaceId || workspace.root !== root) return
    if (workspace.caller !== source) refresh()
    else if (busy && staged) {
      ui.summary.hidden = true
      ui.apply.textContent = current.conflict ? '✓ Решено' : '✓ В staged'
    }
  })
  orca.on('workspace.changed', ({ context }) => {
    if (context?.workspaceId !== workspace?.workspaceId) refresh()
  })
  // Changing split focus or running cd doesn't necessarily change the workspace.
  function poll(force = false) {
    if (pendingLists || pendingReviews || busy || document.hidden || ui.preferences.open) return
    refresh(current, '', true, force)
  }
  window.addEventListener('focus', () => poll(true))
  document.addEventListener('visibilitychange', () => poll(true))
  if (sidebar) document.documentElement.addEventListener('pointerenter', () => poll(true))
  setInterval(poll, sidebar ? 100 : 1000)
  refresh()
}

if (window.orca) start().catch(error => {
  ui.layout.classList.add('collapsed')
  ui.empty.textContent = error.message
  notice(error.message, true)
})
else ui.empty.textContent = 'Откройте плагин в Orca.'
