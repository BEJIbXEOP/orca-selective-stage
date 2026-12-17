// Line terminators are part of the text compared by Git.
export function lines(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

export function parseRanges(patch) {
  return Array.from(patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm), (match) => {
    const oldCount = Number(match[2] ?? 1)
    const newCount = Number(match[4] ?? 1)
    return {
      start: Number(match[1]) - (oldCount ? 1 : 0),
      count: oldCount,
      next: Number(match[3]) - (newCount ? 1 : 0),
      length: newCount
    }
  })
}

function edits(ranges, after) {
  const values = new Map()
  const inserts = new Map()
  for (const { start, count, next, length } of ranges) {
    for (let offset = 0; offset < count; offset++) {
      values.set(start + offset, offset < length ? after[next + offset] : '')
    }
    if (length > count) inserts.set(start + count, after.slice(next + count, next + length))
  }
  return { values, inserts }
}

// A line without a terminator represents EOF. It needs a terminator if an
// independently staged insertion moves it into the interior of the file.
export function joinSections(sections) {
  let text = ''
  for (const section of sections) {
    if (!section) continue
    if (text && !text.endsWith('\n')) text += '\n'
    text += section
  }
  return text
}

export function stagingSections(base, work, ranges) {
  const left = lines(base)
  const right = lines(work)
  const sections = []
  let before = 0
  let after = 0
  for (const range of ranges) {
    if (range.start > before) {
      const text = left.slice(before, range.start).join('')
      sections.push({ result: text, right: text, leftLine: before + 1, rightLine: after + 1 })
    }
    sections.push({
      block: true,
      result: left.slice(range.start, range.start + range.count).join(''),
      right: right.slice(range.next, range.next + range.length).join(''),
      leftLine: range.start + 1,
      rightLine: range.next + 1
    })
    before = range.start + range.count
    after = range.next + range.length
  }
  if (before < left.length) {
    const text = left.slice(before).join('')
    sections.push({ result: text, right: text, leftLine: before + 1, rightLine: after + 1 })
  }
  return sections.length ? sections : [{ result: base, right: work, leftLine: 1, rightLine: 1 }]
}

function markerMatcher(markerSize) {
  const marker = Object.fromEntries([...'<|=>'].map((char) => [char, char.repeat(markerSize)]))
  return (line, char) => {
    if (!line.startsWith(marker[char])) return false
    const next = line[markerSize]
    return next === undefined || next === ' ' || next === '\r' || next === '\n'
  }
}

export function hasConflictMarkers(text, markerSize) {
  // A separator by itself can be a Markdown heading underline.
  const isMark = markerMatcher(markerSize)
  return lines(text).some(line => isMark(line, '<') || isMark(line, '>') || isMark(line, '|'))
}

export function conflictSections(text, markerSize) {
  const sections = []
  const isMark = markerMatcher(markerSize)
  let common = ''
  let block = null
  let side = 'left'

  for (const line of lines(text)) {
    if (!block && isMark(line, '<')) {
      if (common) sections.push({ result: common })
      common = ''
      block = { block: true, left: '', right: '', result: '' }
      side = 'left'
    } else if (block && side === 'left' && isMark(line, '|')) {
      side = 'base'
    } else if (block && side !== 'right' && isMark(line, '=')) {
      side = 'right'
    } else if (block && side === 'right' && isMark(line, '>')) {
      sections.push(block)
      block = null
    } else if (block) {
      if (side !== 'base') block[side] += line
    } else {
      common += line
    }
  }
  if (block) throw new Error('В рабочем файле неполные маркеры конфликта.')
  if (common || !sections.length) sections.push({ result: common })
  return sections
}

export function alignSource(sections, side, ranges, actualSource) {
  // The merged context can contain nonconflicting edits from either side.
  // Align it to the actual source blob so that each side shows its own text.
  const actual = lines(actualSource)
  const changes = edits(ranges, actual)
  let cursor = 0
  let lineNumber = 1
  for (const section of sections) {
    const source = lines(section.block ? section[side] : section.result)
    const aligned = []
    section[`${side}Line`] = lineNumber
    for (const original of source) {
      aligned.push(...changes.inserts.get(cursor) ?? [])
      const value = changes.values.get(cursor) ?? original
      if (value) aligned.push(value)
      cursor++
    }
    section[side] = aligned.join('')
    lineNumber += aligned.length
  }
  sections.at(-1)[side] += (changes.inserts.get(cursor) ?? []).join('')
}

export function sourceProjection(sections, side) {
  return joinSections(sections.map((section) => section.block ? section[side] : section.result))
}
