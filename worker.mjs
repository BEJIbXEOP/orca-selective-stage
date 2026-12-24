import { createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { applyFile, changeFiles, conflict, fileStamp, gitStamp, listFiles, repoBranch, repoGitDir, repoRoot, reviewFile } from './git.mjs'
import { reviewTab } from './review-tab.mjs'
import { terminalDirectory } from './terminal.mjs'
import { floatingEditor } from './floating.mjs'
import { openSource, sourceTarget } from './source.mjs'

const maxDraftSize = 950_000
const statusInterval = 1500

function fileParams(input) {
  const path = input?.path
  if (typeof input?.workspaceId !== 'string' || typeof path !== 'string' ||
      !path || isAbsolute(path) || path.includes('\0') ||
      path.split('/').some((part) => !part || part === '..' || part === '.')) {
    throw new Error('Некорректный путь к файлу.')
  }
  return input
}

export default function activate(orca, locate = terminalDirectory, now = Date.now, floating = floatingEditor(orca), reveal = openSource) {
  const uploads = new Map()
  const selections = new Map()
  const dirtyEditors = new Map()
  const untrackedCounts = new Map()
  let floatingView
  let snapshot

  async function location(signal, expectedId) {
    const context = await orca.host.call('workspace.readContext', {}, { signal })
    const id = context?.workspaceId
    if (expectedId !== undefined && expectedId !== id) {
      throw conflict('Активный workspace изменился. Откройте свежий diff.')
    }
    if (!id) throw new Error('Откройте локальный Git workspace в Orca.')
    const { workspaces } = await orca.host.call('workspace.list', {}, { signal })
    const workspace = workspaces.find((item) => item.id === id)
    if (!workspace || (workspace.hostId !== 'local' && workspace.hostId !== null) ||
        !isAbsolute(workspace.path) || /^[\\/]{2}wsl[.$]/i.test(workspace.path)) {
      throw new Error('Выберите локальный Git workspace.')
    }
    const cwd = await locate(workspace.path, context.terminals, signal)
    return { directory: workspace.path, cwd: cwd ?? workspace.path, workspaceId: id, terminal: Boolean(cwd) }
  }

  async function focusedRepo(signal, expected, locationSample) {
    const active = locationSample ?? await location(signal, expected?.workspaceId)
    let root
    try {
      root = await repoRoot(active.cwd, signal)
    } catch (error) {
      if (/not a git repository/i.test(error.message)) {
        throw new Error('Нет Git-репозитория в ' + active.cwd)
      }
      throw error
    }
    if (expected && expected.root !== root) {
      throw conflict('Активный репозиторий изменился. Обновите список изменений.')
    }
    return { ...active, root }
  }

  orca.panels.handle('surface', (_input, { panel }) => panel.surface)
  orca.panels.handle('floating.status', (_input, { panel, signal }) => {
    if (panel.id !== 'orca-cli') throw new Error('Проверка доступна только из Orca CLI.')
    return floating.checkTarget(signal)
  })
  orca.panels.handle('location', (_input, { signal }) => location(signal))
  function prepareStage({ workspaceId, root, area }, panel) {
    const view = floatingView
    if (area !== 'staged' && panel.surface === 'editor' && view?.panelId === panel.id &&
        view.workspaceId === workspaceId && view.root === root) {
      floating.prepare?.(view)
      return view
    }
  }

  async function list(input, { signal, panel }) {
    const active = await location(signal)
    const { workspaceId, cwd, terminal } = active
    const previous = input?.ifChanged
    const polling = previous?.workspaceId === workspaceId && previous.cwd === cwd
    // Stat Git metadata on the fast focus poll. Plain worktree edits need a
    // periodic status scan even when no index or ref changed.
    let tree = snapshot
    if (!polling || input.force || tree?.workspaceId !== workspaceId || tree.cwd !== cwd ||
        now() - tree.checked >= statusInterval || await gitStamp(tree.dir) !== tree.gitState) {
      const { root } = await focusedRepo(signal, undefined, active)
      const dir = await repoGitDir(root, signal)
      const gitState = await gitStamp(dir)
      const [listing, branch] = await Promise.all([listFiles(root, signal, untrackedCounts), repoBranch(root, signal)])
      const treeId = createHash('sha256').update(JSON.stringify([root, branch, listing])).digest('hex')
      tree = { workspaceId, cwd, root, dir, branch, listing, treeId, gitState, checked: now() }
      snapshot = tree
    }
    const { root, listing, branch, treeId, gitState } = tree
    const watching = polling && previous.current
    if (watching?.focused && input.token === floatingView?.token) {
      prepareStage({ workspaceId, root, area: watching.area }, panel)
    }
    let reviewChanged = Boolean(watching && previous.gitState !== gitState)
    if (watching && !reviewChanged && watching.area !== 'staged') {
      const file = listing.files.find(f => f.path === watching.path && f.area === watching.area && !f.unsupportedPath)
      if (file) reviewChanged = await fileStamp(join(root, file.path)) !== watching.stamp
    }
    if (polling && previous.treeId === treeId && !reviewChanged) return null
    const selected = selections.get(workspaceId)
    const selection = selected?.root === root && (panel.surface === 'panel' || input?.token === selected.token)
      ? selected : null
    return { workspaceId, cwd, terminal, root, branch, ...listing, treeId, gitState, reviewChanged, selection, caller: panel.id }
  }

  orca.panels.handle('list', async (input, context) => {
    // Orca shares 120 panel calls per 10 s across the tree, settings and editors.
    // Sample at 100 ms inside a single request and return on the first change.
    const watch = context.panel.surface === 'panel' && input?.watch && input.ifChanged && !input.force
    for (let attempt = 0; ; attempt++) {
      const start = Date.now()
      const result = await list(input, context)
      if (result || !watch || attempt === 2) return result
      await delay(Math.max(0, 100 - (Date.now() - start)), undefined, { signal: context.signal })
    }
  })

  orca.panels.handle('source', async (input, { signal }) => {
    const { workspaceId, path, area, position } = fileParams(input)
    const repo = await focusedRepo(signal, input)
    if (snapshot?.workspaceId !== workspaceId || snapshot.root !== repo.root ||
        !snapshot.listing.files.some(f => f.path === path && f.area === area && !f.unsupportedPath)) {
      throw conflict('Обновите список изменений перед открытием файла.')
    }
    const target = await sourceTarget(repo, path, position)
    // Orca's custom editor command takes a file but no line or column.
    // Keep jumps from a diff positioned in the native editor.
    if (!position && await orca.settings.get('treeEditor') !== 'source') target.editor = 'solid'
    const fallback = await reveal(target, signal)
    return fallback ? { opened: true, fallback } : { opened: true }
  })

  orca.panels.handle('open', async (input, { signal, panel }) => {
    const { workspaceId, path, area } = fileParams(input)
    if (panel.surface !== 'panel' || !['unstaged', 'staged', 'untracked', 'conflicts'].includes(area)) {
      throw new Error('Выберите файл в боковой панели.')
    }
    const { directory, root } = await focusedRepo(signal, input)
    let fallback
    if (floatingView) floating.invalidate?.(floatingView)
    floatingView = undefined
    if (await orca.settings.get('diffTarget') !== 'tab') {
      let editor
      try {
        editor = await floating.open(signal, area !== 'staged')
      } catch {
        signal?.throwIfAborted()
        fallback = 'Плавающий diff недоступен. Открыта вкладка проекта.'
      }
      // CLI startup can cross a workspace or terminal switch.
      await focusedRepo(signal, input)
      if (editor) {
        floatingView = Object.assign(editor, { workspaceId, root })
        if (area !== 'staged') floating.prepare?.(floatingView)
        const selection = { workspaceId, root, token: editor.token, path, area, floating: true }
        selections.set(workspaceId, selection)
        orca.panels.post('selected', selection, { panel: editor.panelId })
        return { ok: true, floating: true }
      }
    }
    const tab = await reviewTab(directory)
    await orca.host.call('editor.open', { workspaceId, path: tab.path }, { signal })
    // A cold editor reads this on its first list. A reused tab hears the event.
    const selection = { workspaceId, root, token: tab.token, path, area }
    selections.set(workspaceId, selection)
    orca.panels.post('selected', selection)
    return fallback ? { ok: true, fallback } : { ok: true }
  })

  orca.panels.handle('floating.blur', (_input, { panel }) => {
    if (floatingView?.panelId === panel.id) floating.invalidate(floatingView)
    return { ok: true }
  })

  // Protect in-memory edits from whole-file actions in another frame. Expire
  // registrations when Orca closes a tab without running its pagehide handler.
  orca.panels.handle('drafts', ({ files, preparingStage }, { panel }) => {
    if (panel.surface !== 'editor' || !Array.isArray(files)) throw new Error('Некорректный черновик.')
    if (preparingStage && floatingView?.panelId === panel.id) floating.prepare?.(floatingView)
    if (files.length) dirtyEditors.set(panel.id, { files, expires: Date.now() + 90_000 })
    else dirtyEditors.delete(panel.id)
    return { ok: true }
  })

  orca.panels.handle('review', async (input, { signal }) => {
    const { path } = fileParams(input)
    const { root } = await focusedRepo(signal, input)
    return reviewFile(root, path, signal, input.area)
  })

  async function minimize(view, signal, valid = () => true) {
    try {
      return { hidden: await floating.minimize(view, signal, () => view === floatingView && valid()) }
    } catch {
      // A shortcut failure must never turn a successful write into a failed one.
      return { warning: 'Индекс обновлён. Не удалось свернуть окно. Проверьте сочетание в настройках ⚙.' }
    }
  }

  async function indexChanged({ workspaceId, root, path }, panel, signal, view, closing) {
    const change = { workspaceId, root, source: panel.id }
    if (view && path) change.staged = true
    orca.panels.post('index.changed', change)
    if (view && view === floatingView) {
      const { warning } = await (closing ?? minimize(view, signal))
      if (warning) return { ok: true, warning }
    }
    return { ok: true }
  }

  orca.panels.handle('files', async (input, { signal, panel }) => {
    const { workspaceId, paths, area } = input
    if (!Array.isArray(paths) || !paths.length || paths.length > 1500) {
      throw new Error('Выберите файлы.')
    }
    for (const path of paths) fileParams({ workspaceId, path })
    const view = prepareStage(input, panel)
    const { root } = await focusedRepo(signal, input)
    for (const [id, editor] of dirtyEditors) {
      if (editor.expires < Date.now()) dirtyEditors.delete(id)
      else if (id !== panel.id && editor.files.some(file => file.root === root && paths.includes(file.path))) {
        throw conflict('Во вкладке есть черновик. Примените или сбросьте его перед операцией со всем файлом.')
      }
    }
    await changeFiles(root, area, paths, signal)
    return indexChanged(input, panel, signal, view)
  })

  orca.panels.handle('draft.part', ({ revision, offset, part } = {}, { panel }) => {
    const time = Date.now()
    for (const [id, upload] of uploads) {
      if (upload.expires < time) uploads.delete(id)
    }
    if (typeof revision !== 'string' || !Number.isInteger(offset) || offset < 0 ||
        typeof part !== 'string' || !part.length || part.length > 8000) {
      throw new Error('Некорректный черновик.')
    }
    if (offset === 0) uploads.set(panel.id, { revision, text: '', expires: time + 60_000 })
    const upload = uploads.get(panel.id)
    if (!upload || upload.revision !== revision || upload.text.length !== offset ||
        upload.text.length + part.length > maxDraftSize) {
      uploads.delete(panel.id)
      throw new Error('Не удалось передать черновик в Git.')
    }
    upload.text += part
    return { ok: true }
  })

  orca.panels.handle('apply', async (input, { signal, panel }) => {
    const { path, revision } = fileParams(input)
    if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
      throw new Error('Откройте свежий diff.')
    }
    const upload = uploads.get(panel.id)
    uploads.delete(panel.id)
    const draft = input.draft ?? (upload?.revision === revision &&
      upload.text.length === input.length && upload.expires >= Date.now() ? upload.text : '')
    let params
    try {
      params = JSON.parse(draft)
    } catch {
      throw new Error('Некорректный черновик.')
    }
    const view = input.keepOpen === true ? null : prepareStage(input, panel)
    // Only the floating "В staged" action is optimistic. Validate the active
    // repo and write Git in parallel, keeping the draft until Git confirms.
    let failed = false
    const closing = view && ['unstaged', 'untracked'].includes(input.area)
      ? minimize(view, signal, () => !failed) : null
    try {
      const { root } = await focusedRepo(signal, input)
      await applyFile(root, {
        path, area: input.area, revision, values: params.values, metadata: params.metadata === true,
        remove: params.remove === true, resolved: params.resolved
      }, signal)
    } catch (error) {
      failed = true
      if (closing && view === floatingView) {
        orca.panels.post('stage.failed', { workspaceId: view.workspaceId, root: view.root, path, message: error.message })
        if ((await closing).hidden && view === floatingView) {
          // Maximize is idempotent. Never toggle again or bring back a newer diff.
          const context = await orca.host.call('workspace.readContext', {}, { signal }).catch(() => null)
          if (context?.workspaceId === view.workspaceId && view === floatingView) {
            await orca.host.call('commands.run', { action: 'floatingWorkspace.maximize' }, { signal }).catch(() => {})
          }
        }
      }
      throw error
    }
    return indexChanged(input, panel, signal, view, closing)
  })
}
