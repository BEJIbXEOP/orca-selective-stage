import { Decoration, EditorView, WidgetType } from '@codemirror/view'
import { diffWordsWithSpace } from 'diff'
import { codeEditor, decorationLayer } from '../src/editor.mjs'
import { blockProgress, normalize, offsets, rows } from '../src/draft.mjs'
import { paneSearch } from './search.mjs'

const layout = decorationLayer()

class Space extends WidgetType {
  constructor(count, height, expand, handled = false) {
    super()
    this.count = count
    this.height = height
    this.expand = expand
    this.handled = handled
  }
  get estimatedHeight() { return (this.expand ? 1 : this.count) * this.height }
  toDOM() {
    const element = document.createElement(this.expand ? 'button' : 'div')
    element.style.height = this.estimatedHeight + 'px'
    element.className = this.expand ? 'folded' : this.handled ? 'spacer handled' : 'spacer'
    if (this.expand) {
      element.textContent = '···  ' + this.count + ' строк  ···'
      element.onclick = this.expand
    }
    return element
  }
}

function wordMarks(text, comparisons, start, marks) {
  if (!text) return
  const changed = []
  for (const other of new Set(comparisons)) {
    if (!other || text === other || text.length + other.length > 12000) continue
    const parts = diffWordsWithSpace(text, other, { maxEditLength: 180 })
    if (!parts) continue
    let from = start
    for (const part of parts) {
      if (part.added) continue
      const to = from + part.value.length
      if (part.removed && part.value.trim()) changed.push([from, to])
      from = to
    }
  }
  // The result can differ from both sources at the same position.
  const merged = []
  for (const [from, to] of changed.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1)
    if (last && from <= last[1]) last[1] = Math.max(last[1], to)
    else merged.push([from, to])
  }
  for (const [from, to] of merged) marks.push(Decoration.mark({ class: 'word' }).range(from, to))
}

function decorate(pane, block, index, info, color, other, expand) {
  const { view, starts, values, marks } = pane
  const text = values[index]
  const start = starts[index]
  const end = starts[index + 1]
  const doc = view.state.doc
  const count = info.counts[pane.key]
  if (info.fold) {
    const first = doc.lineAt(start).number + 3
    const last = first + count - 7
    marks.push(Decoration.replace({ block: true, widget: new Space(count - 6, info.height, expand) })
      .range(doc.line(first).from, doc.line(last).to))
    return
  }
  const handled = info.status?.[pane.key]
  if (block) {
    let pos = start
    const picked = pane.key === 'right' ? info.picked : null
    for (const [line, row] of rows(text).entries()) {
      const tone = handled || picked?.has(line) ? 'handled' : color
      marks.push(Decoration.line({ class: 'marked ' + tone }).range(doc.lineAt(pos).from))
      pos += row.length
    }
    if (info.merge || !handled) wordMarks(text, other, start, marks)
  }
  const gap = info.size - count
  if (gap > 0) {
    const side = end === doc.length && end > 0 && doc.lineAt(end).length > 0 ? 1 : -1
    marks.push(Decoration.widget({ block: true, widget: new Space(gap, info.height, null, handled), side }).range(end))
  }
}

const icons = {
  take: 'M4 5l7 7-7 7 M13 5l7 7-7 7',
  revert: 'M4 19v-2a7 7 0 0 1 7-7h9 M14 4l6 6-6 6',
  accept: 'M4 12l5 5L20 6',
  reject: 'M6 6l12 12 M18 6L6 18'
}

function blockButton(parent, icon, title, action, disabled = false) {
  const button = document.createElement('button')
  button.className = icon
  button.title = title
  button.setAttribute('aria-label', title)
  button.disabled = disabled
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', icons[icon === 'append' ? 'take' : icon])
  if (icon === 'append') path.setAttribute('transform', 'rotate(30 12 12)')
  svg.append(path)
  button.append(svg)
  button.onclick = action
  parent.append(button)
}

export class Comparison {
  constructor(parent, review, draft, actions, height) {
    this.height = height
    this.parent = parent
    this.review = review
    this.actions = actions
    this.merge = review.file.conflict
    this.unstage = review.file.area === 'staged'
    this.panes = []
    this.rails = []
    this.expanded = new Set()
    parent.replaceChildren()
    parent.classList.toggle('merge', this.merge)
    const search = paneSearch()
    const columns = this.merge
      ? [['left', 'Локальная версия'], ['result', 'Результат'], ['right', 'Внешняя версия']]
      : this.unstage ? [['right', 'HEAD'], ['result', 'Индекс · черновик']]
        : [['result', 'Индекс · черновик'], ['right', 'Рабочая копия']]
    for (const [key, label] of columns) {
      if (this.panes.length) {
        const rail = document.createElement('div')
        rail.className = 'rail'
        const track = document.createElement('div')
        track.className = 'track'
        rail.append(track)
        parent.append(rail)
        this.rails.push(track)
      }
      const node = document.createElement('div')
      node.className = 'pane ' + key
      const title = document.createElement('div')
      title.className = 'title'
      title.textContent = label
      const code = document.createElement('div')
      code.className = 'code'
      node.append(title, code)
      parent.append(node)
      const values = key === 'result' ? draft.values : review.sections.map(s => normalize(s[key]))
      const pane = codeEditor(code, {
        text: values.join(''), file: review.file.path, label,
        readOnly: key !== 'result',
        extra: [
          layout.field, search(label),
          // The external search bar moves the selection without a keyup in the code pane.
          EditorView.updateListener.of(update => {
            if (update.transactions.some(tr => tr.isUserEvent('select.search'))) this.select(pane)
          })
        ],
        onChange: update => {
          if (!this.updating) actions.edit(update.changes, update.state.doc)
        }
      })
      Object.assign(pane, { key, values, starts: offsets(values) })
      this.panes.push(pane)
      if (key === 'result') this.result = pane
      const scroller = pane.view.scrollDOM
      if (!this.merge && this.panes.length === 2) {
        // The number column grows with the font and the document's digit count.
        const rail = this.rails[0].parentElement
        this.numberObserver = new ResizeObserver(([entry]) => {
          rail.style.setProperty('--number-width', entry.borderBoxSize[0].inlineSize + 'px')
        })
        this.numberObserver.observe(scroller.querySelector('.cm-lineNumbers'))
      }
      scroller.addEventListener('scroll', () => this.scroll(scroller.scrollTop))
      code.addEventListener('mousedown', event => {
        if (event.button !== 0 || !(event.ctrlKey || event.metaKey) || !event.target.closest('.cm-line')) return
        const offset = pane.view.posAtCoords({ x: event.clientX, y: event.clientY })
        if (offset == null) return
        event.preventDefault()
        event.stopPropagation()
        actions.source(this.sourcePosition(pane, offset))
      }, true)
      code.addEventListener('pointerup', () => {
        cancelAnimationFrame(this.selectionFrame)
        this.selectionFrame = requestAnimationFrame(() => this.select(pane))
      })
      code.addEventListener('keyup', event => {
        if (!/^F\d+$/.test(event.key) && !['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) this.select(pane)
      })
    }
  }

  sourcePosition(pane = this.cursorPane, offset) {
    const active = Math.max(0, this.active)
    if (!pane) {
      // F7 moves the viewport without moving CodeMirror's cursor.
      pane = this.merge ? this.panes.find(p => p.values[active]) : this.panes.at(-1)
      pane ??= this.result
      offset = pane.starts[active]
    }
    const { doc, selection } = pane.view.state
    offset ??= selection.main.head
    const row = doc.lineAt(offset)
    const column = offset - row.from + 1
    if (!this.merge && !this.unstage) {
      const work = this.panes.at(-1)
      if (pane === work) return { line: row.number, column }
      const index = Math.min(pane.values.length - 1, pane.starts.findLastIndex(start => start <= offset))
      const delta = row.number - doc.lineAt(pane.starts[index]).number
      const line = work.view.state.doc.lineAt(work.starts[index]).number
      return { line: line + Math.min(delta, Math.max(0, rows(work.values[index]).length - 1)), column }
    }
    const context = [-2, -1, 0, 1, 2].map(delta => {
      const line = row.number + delta
      return line > 0 && line <= doc.lines ? doc.line(line).text.slice(0, 160) : null
    })
    return { line: row.number, column, context }
  }

  select(pane) {
    if (!this.parent.contains(pane.view.dom)) return
    this.cursorPane = pane
    const selection = pane.view.state.selection
    const { from, to } = selection.main
    const start = pane.starts.findIndex((offset, i) =>
      i < pane.values.length && from >= offset && from < pane.starts[i + 1])
    if (this.review.sections[start]?.block) this.activate(start)
    const canTake = !this.merge && from !== to && selection.ranges.length === 1 &&
      this.review.sections.some((section, i) => section.block && from < pane.starts[i + 1] && to > pane.starts[i])
    this.selection = canTake ? { pane, from, to } : null
    this.actions.controls()
  }

  activate(index) {
    this.active = index
    for (const track of this.rails) {
      for (const join of track.children) join.classList.toggle('active', Number(join.dataset.index) === index)
    }
  }

  scroll(top) {
    // All panes have the same aligned blocks, but the horizontal scrollbar
    // and EOF line can change the last visible row by a few pixels.
    top = Math.min(top, ...this.panes.map(({ view }) =>
      view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight))
    for (const { view } of this.panes) {
      const scroller = view.scrollDOM
      if (Math.abs(scroller.scrollTop - top) > 1) scroller.scrollTop = top
    }
    for (const track of this.rails) track.style.setProperty('--scroll-top', top + 'px')
  }

  jump(index) {
    cancelAnimationFrame(this.selectionFrame)
    this.cursorPane = null
    this.activate(index)
    this.scroll(Math.max(0, this.positions[index] - 4 * this.height))
  }

  reflow(height, draft, folded) {
    const row = this.result.view.scrollDOM.scrollTop / this.height
    if (this.height !== height) {
      this.height = height
      const selection = this.selection
      this.draw(draft, folded)
      this.selection = selection
    }
    for (const { view } of this.panes) view.requestMeasure()
    requestAnimationFrame(() => {
      if (this.parent.contains(this.result.view.dom)) this.scroll(row * this.height)
    })
  }

  draw(draft, folded) {
    const height = this.height
    this.progress = blockProgress(this.review, draft)
    this.active ??= this.progress.pending[0] ?? this.progress.blocks.keys().next().value ?? -1
    this.updating = true
    this.selection = null
    const { view } = this.result
    const text = draft.values.join('')
    if (view.state.doc.toString() !== text) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } })
    }
    this.result.values = draft.values
    this.result.starts = offsets(draft.values)
    this.positions = []
    for (const pane of this.panes) pane.marks = []
    for (const track of this.rails) track.replaceChildren()
    let top = 0
    this.review.sections.forEach((section, i) => {
      // Typing into an empty block can join it to the next section. A shared
      // physical line must only contribute once to the height of the diff.
      const counts = Object.fromEntries(this.panes.map(p => {
        const start = p.starts[i]
        const continued = p.values[i] && p.view.state.doc.lineAt(start).from !== start
        return [p.key, rows(p.values[i]).length - (continued ? 1 : 0)]
      }))
      // A taken deletion leaves both texts empty. Keep a row for the revert button.
      const size = Math.max(section.block ? 1 : 0, ...Object.values(counts))
      const fold = folded && !section.block && !this.expanded.has(i) && size > 9 &&
        this.panes.every(p => p.values[i] === draft.values[i] && p.view.state.doc.lineAt(p.starts[i]).from === p.starts[i])
      const decision = draft.decisions[i]
      const status = this.progress.blocks.get(i)
      const picked = decision.picked && new Set(decision.picked)
      const info = { counts, size, fold, height, status, picked, merge: this.merge }
      this.positions.push(top)
      const before = this.unstage ? section.right : section.result
      const after = this.unstage ? section.result : section.right
      const color = this.merge ? (status?.done ? 'done' : 'conflict') :
        !before ? 'add' : !after ? 'del' : 'change'
      const left = normalize(section.left)
      const right = normalize(section.right)
      for (const pane of this.panes) {
        const other = pane === this.result ? (this.merge ? [left, right] : [right])
          : [draft.values[i] || (pane.key === 'left' ? right : left)]
        decorate(pane, section.block, i, info, color, other, () => {
          this.expanded.add(i)
          this.draw(draft, folded)
        })
      }
      if (section.block) {
        this.rails.forEach((track, rail) => {
          const left = this.panes[rail]
          const right = this.panes[rail + 1]
          const side = left === this.result ? right.key : left.key
          const join = document.createElement('div')
          join.className = 'join ' + (status[side] ? 'handled' : color)
          join.dataset.index = i
          join.style.setProperty('--block-top', top + 'px')
          join.style.height = Math.max(1, size) * height + 'px'
          join.style.setProperty('--start', Math.max(2, counts[left.key] * height) + 'px')
          join.style.setProperty('--end', Math.max(2, counts[right.key] * height) + 'px')
          if (this.merge) {
            const name = side === 'left' ? 'локальную версию' : 'внешнюю версию'
            const locked = status[side]
            const append = !locked && !this.review.leftMissing && !this.review.rightMissing &&
              draft.values[i] && section[side]
            const icon = decision[side] === true ? 'accept' : append ? 'append' : 'take'
            const title = append ? 'Добавить ' + name + ' после текущего текста блока' : 'Принять ' + name
            if (append) join.style.setProperty(side === 'left' ? '--end-top' : '--start-top',
              Math.max(0, counts.result * height - 2) + 'px')
            blockButton(join, icon, title,
              () => this.actions.decide(i, side, true), locked)
            blockButton(join, 'reject', 'Отклонить ' + name, () => this.actions.decide(i, side, false), locked)
          } else if (decision.skipped) {
            blockButton(join, 'reject', 'Блок пропущен', null, true)
            blockButton(join, 'revert', 'Отменить пропуск блока', () => this.actions.skip(i))
          } else if (status.done) {
            blockButton(join, 'revert', 'Вернуть блок', () => this.actions.take(i, true))
            blockButton(join, 'accept', 'Блок перенесён', null, true)
          } else {
            blockButton(join, 'take', 'Взять блок в черновик', () => this.actions.take(i, false))
            const partial = draft.values[i] !== normalize(section.result)
            const title = partial ? 'Пропустить остаток блока, сохранив черновик' :
              this.unstage ? 'Оставить блок в Staged' : 'Пропустить блок, оставить изменения в рабочем файле'
            blockButton(join, 'reject', title, () => this.actions.skip(i))
          }
          track.append(join)
        })
      }
      top += (fold ? 7 : size) * height
    })
    for (const pane of this.panes) layout.set(pane.view, pane.marks)
    this.activate(this.active)
    this.scroll(view.scrollDOM.scrollTop)
    this.updating = false
  }

  destroy() {
    cancelAnimationFrame(this.selectionFrame)
    this.numberObserver?.disconnect()
    for (const pane of this.panes) pane.destroy()
    this.parent.replaceChildren()
  }
}
