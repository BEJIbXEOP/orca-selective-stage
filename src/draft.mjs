// Offsets are relative to the full editable document. A manual edit can span
// multiple blocks, so carry the boundaries through CodeMirror's change set.
export const normalize = text => (text ?? '').replace(/\r\n?/g, '\n')
export const rows = text => text.match(/[^\n]*\n|[^\n]+$/g) ?? []

// Keep separate sessions even when two workspaces point to the same repository.
export function draftsFor(caches, { workspaceId, root }) {
  const id = JSON.stringify([workspaceId, root])
  if (!caches.has(id)) caches.set(id, { root, drafts: new Map() })
  return caches.get(id).drafts
}

export function* dirtyDrafts(caches) {
  for (const { root, drafts } of caches.values()) {
    for (const session of drafts.values()) {
      if (session.dirty) yield { root, path: session.review.file.path, session }
    }
  }
}

export function initialDraft(review) {
  return {
    values: review.sections.map(section => normalize(section.result)),
    decisions: review.sections.map(() => ({})),
    metadata: false, remove: false
  }
}

export function offsets(values) {
  const starts = [0]
  for (const value of values) starts.push(starts.at(-1) + value.length)
  return starts
}

export function manualEdit(sections, draft, changes, doc) {
  const bounds = offsets(draft.values)
  const decisions = draft.decisions.slice()
  let start = 0
  const values = sections.map((section, i) => {
    // At a shared boundary, prefer the editable conflict over its context.
    // A replacement spanning several boundaries must consume the insertion once.
    const end = i === sections.length - 1 ? doc.length :
      Math.max(start, changes.mapPos(bounds[i + 1], section.block ? 1 : -1))
    const value = doc.sliceString(start, end)
    start = end
    if (section.block && value !== draft.values[i]) decisions[i] = {}
    return value
  })
  return { ...draft, values, decisions, remove: false }
}

// Keep the original row numbers while selecting disjoint additions or deletions.
// After a manual edit, subsequent picks use the edited block as their base.
export function takeLines(draft, index, target, from, to, onResult = false) {
  const values = draft.values.slice()
  const decisions = draft.decisions.slice()
  const { base = values[index], picked = [] } = decisions[index]
  const before = rows(base)
  const after = rows(target)
  const selected = new Set(picked)
  let visible = 0
  const lines = []
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    const row = selected.has(i) ? after[i] : before[i]
    const position = onResult ? visible : i
    if ((!onResult || row !== undefined) && position >= from && position < to) selected.add(i)
    if (row !== undefined) visible++
    const value = selected.has(i) ? after[i] : before[i]
    if (value !== undefined) lines.push(value)
  }
  values[index] = lines.map((line, i) =>
    i < lines.length - 1 && !line.endsWith('\n') ? line + '\n' : line
  ).join('')
  decisions[index] = { base, picked: [...selected] }
  return { ...draft, values, decisions }
}

export function decide(review, draft, index, side, accept) {
  const section = review.sections[index]
  const decision = { ...draft.decisions[index], [side]: accept }
  const values = draft.values.slice()
  const decisions = draft.decisions.slice()
  let remove = draft.remove
  if (accept) {
    const incoming = normalize(section[side])
    if (review.leftMissing || review.rightMissing) {
      remove = Boolean(review[side + 'Missing'])
      values[index] = incoming
      decision[side === 'left' ? 'right' : 'left'] = false
    } else {
      const current = values[index]
      const separator = current && incoming && !current.endsWith('\n') ? '\n' : ''
      values[index] = current + separator + incoming
    }
  }
  decision.done = decision.left !== undefined && decision.right !== undefined
  decisions[index] = decision
  return { ...draft, values, decisions, remove }
}

export function isDirty(review, draft) {
  return draft.metadata || draft.remove || draft.values.some((value, i) =>
    value !== normalize(review.sections[i].result) ||
    (review.file.conflict && Object.keys(draft.decisions[i]).length > 0))
}
