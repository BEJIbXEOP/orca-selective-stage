import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { cli } from './terminal.mjs'
import { reviewTab } from './review-tab.mjs'
import { shortcut } from './shortcut.mjs'

const run = promisify(execFile)
const target = 'global-floating-terminal'
const worktree = ['--worktree', 'id:' + target]

async function local(args, signal) {
  const { stdout } = await run(cli, [...args, '--environment', 'local', '--json'],
    { signal, timeout: 5000, windowsHide: true })
  const reply = JSON.parse(stdout)
  if (!reply.ok) throw new Error('Orca CLI отклонила запрос.')
  return reply.result
}

// file open can return opened:true before Orca has actually mounted an editor.
// Wait for our own document in a visible editor, not just for a successful CLI exit.
export function floatingEditor(orca, invoke = local, home = homedir(), waitMs = 1100) {
  const waiting = new Map()
  orca.panels.handle('floating.ready', ({ id, token }, { panel }) => {
    const pending = waiting.get(id)
    if (pending && panel.surface === 'editor' && pending.token === token &&
        (!pending.panelId || pending.panelId === panel.id)) pending.resolve(panel.id)
    return { ok: true }
  })

  function visible(token, signal, timeout, panelId) {
    signal?.throwIfAborted()
    const id = randomUUID()
    return new Promise(resolve => {
      function finish(panelId) {
        clearTimeout(timer)
        clearInterval(interval)
        signal?.removeEventListener('abort', abort)
        waiting.delete(id)
        resolve(panelId)
      }
      const check = () => orca.panels.post('floating.check', { id, token, focused: Boolean(panelId) },
        panelId ? { panel: panelId } : undefined)
      const abort = () => finish(null)
      const timer = setTimeout(abort, timeout)
      // Allow a cold editor to mount. A focus check must never wait for the user to come back.
      const interval = panelId ? undefined : setInterval(check, 120)
      waiting.set(id, { token, panelId, resolve: finish })
      signal?.addEventListener('abort', abort, { once: true })
      check()
    })
  }

  async function open(signal) {
    const tab = await reviewTab(home, true)
    async function reveal() {
      const result = await invoke(['file', 'open', tab.path, ...worktree, '--focus'], signal)
      if (!result.opened || result.worktree !== target) throw new Error('Плавающее пространство недоступно.')
    }
    // Maximize is unavailable if the panel is already visible or the host lacks the shortcut.
    await orca.host.call('commands.run', { action: 'floatingWorkspace.maximize' }, { signal })
      .catch(() => {})
    await reveal()
    let panelId = await visible(tab.token, signal, waitMs)
    if (!panelId) {
      signal?.throwIfAborted()
      // Orca 1.4.311 leaves the first file-only floating group empty. Mount the
      // group with a blank tab and remove only the page created by this request.
      const { browserPageId } = await invoke(['tab', 'create', ...worktree, '--url', 'about:blank'], signal)
      if (!browserPageId) throw new Error('Не удалось подготовить плавающее пространство.')
      try {
        await reveal()
        panelId = await visible(tab.token, signal, waitMs * 2)
      } finally {
        await invoke(['tab', 'close', ...worktree, '--page', browserPageId]).catch(() => {})
      }
    }
    if (!panelId) throw new Error('Плавающий редактор не ответил.')
    return { token: tab.token, panelId }
  }

  async function minimize(editor, signal) {
    const settings = await orca.settings.get()
    if (!settings.autoMinimize || settings.diffTarget !== 'floating') return
    const key = shortcut(settings.minimizeShortcut)
    if (!key) throw new Error('Проверьте сочетание для сворачивания.')
    const { app } = await invoke(['status'], signal)
    if (!Number.isSafeInteger(app?.pid) || app.pid <= 0) throw new Error('Orca недоступна.')
    const targetApp = ['--app', 'pid:' + app.pid]
    const { windows } = await invoke(['computer', 'list-windows', ...targetApp], signal)
    if (windows.length !== 1 || windows[0].app.pid !== app.pid || windows[0].index !== 0 ||
        windows[0].isMinimized || windows[0].isOffscreen) throw new Error('Нет однозначного окна Orca.')
    // Re-check the actual editor after CLI discovery. Never restore a window or
    // retry a toggle: the first invocation may already have hidden the overlay.
    if (!await visible(editor.token, signal, 350, editor.panelId)) return
    await invoke(['computer', 'hotkey', ...targetApp, '--window-index', '0', '--key', key, '--no-screenshot'], signal)
  }
  return { open, minimize }
}
