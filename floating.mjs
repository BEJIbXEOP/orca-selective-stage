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

// The trusted worker gets a filtered environment. Ask logind for this user's
// active local X11 session when Orca did not pass DISPLAY. Never guess :0.
export async function x11Display(signal, env = process.env, uid = process.getuid?.(), exec = run) {
  if (env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland') return null
  const localDisplay = /^:\d+(?:\.\d+)?$/
  if (env.DISPLAY) return localDisplay.test(env.DISPLAY) ? env.DISPLAY : null
  if (!Number.isSafeInteger(uid)) return null
  const options = { signal, timeout: 500 }
  const user = await exec('loginctl', ['show-user', String(uid), '-p', 'Display', '--value'], options)
  const id = user.stdout.trim()
  if (!/^[a-zA-Z0-9_]+$/.test(id)) return null
  const session = await exec('loginctl', ['show-session', id, '-p', 'Display', '-p', 'Type',
    '-p', 'Active', '-p', 'Remote', '-p', 'User'], options)
  const data = Object.fromEntries(session.stdout.trim().split('\n').map(line => line.split('=')))
  if (data.Type !== 'x11' || data.Active !== 'yes' || data.Remote !== 'no' || data.User !== String(uid)) return null
  return localDisplay.test(data.Display) ? data.Display : null
}

// Orca's Linux CLI launches Electron and eventually calls xdotool. For the
// default chord on X11, address the focused X window directly. Never activate
// a window, send global input, or retry a key that may already have run.
export async function focusedX11Window(targetApp, signal, display, exec = run) {
  const env = { ...process.env, DISPLAY: display }
  const options = { env, signal, timeout: 500 }
  const [visible, { stdout }] = await Promise.all([
    exec('xdotool', ['search', '--onlyvisible', '--pid', targetApp.slice(4)], options),
    exec('xdotool', ['getwindowfocus', 'getwindowpid', 'getwindowgeometry', '--shell'], options)
  ])
  const match = /^(\d+)\nWINDOW=([1-9]\d*)\n/.exec(stdout)
  if (!match || 'pid:' + match[1] !== targetApp) return null
  const id = match[2]
  if (visible.stdout.trim() !== id) return null
  return () => exec('xdotool', ['key', '--window', id, '--delay', '3', 'ctrl+alt+a'],
    { env, signal, timeout: 1000 })
}

// file open can return opened:true before Orca has actually mounted an editor.
// Wait for our own document in a visible editor, not just for a successful CLI exit.
export function floatingEditor(orca, invoke = local, home = homedir(), waitMs = 1100, now = Date.now,
  direct = invoke === local && process.platform === 'linux' ? focusedX11Window : null,
  displayFor = x11Display) {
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

  async function open(signal, staging = false) {
    const tab = await reviewTab(home, true)
    const editor = { token: tab.token }
    // Overlap window discovery with Orca mounting the floating document.
    if (staging) prepare(editor)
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
    editor.panelId = panelId
    return editor
  }

  async function windowTarget(key, signal) {
    const [{ app }, display] = await Promise.all([
      invoke(['status'], signal),
      direct && key === 'Ctrl+Alt+A' ? displayFor(signal).catch(() => null) : null
    ])
    if (!Number.isSafeInteger(app?.pid) || app.pid <= 0) throw new Error('Orca недоступна.')
    const targetApp = 'pid:' + app.pid
    if (display) return { targetApp, display }
    return cliWindow(targetApp, signal)
  }

  async function cliWindow(targetApp, signal) {
    const { windows } = await invoke(['computer', 'list-windows', '--app', targetApp], signal)
    if (windows.length !== 1 || 'pid:' + windows[0].app.pid !== targetApp || windows[0].index !== 0 ||
        windows[0].isMinimized || windows[0].isOffscreen) throw new Error('Нет однозначного окна Orca.')
    return { targetApp }
  }

  // Read-only dev probe. Run in the worker, whose desktop environment can
  // differ from the shell running the plugin's tests.
  async function checkTarget(signal) {
    const settings = await orca.settings.get()
    if (!settings.autoMinimize || settings.diffTarget !== 'floating') return { route: 'disabled' }
    const { targetApp, display } = await windowTarget(shortcut(settings.minimizeShortcut), signal)
    if (!display) return { route: 'cli' }
    const start = now()
    const send = await direct(targetApp, signal, display)
    return { route: 'x11', focusedWindow: Boolean(send), checkMs: now() - start }
  }

  // The focused editor's existing poll refreshes discovery just before expiry.
  // Keep the previous check usable during refresh, never beyond its 15 s limit.
  let prepared
  function prepare(editor) {
    const start = now()
    if (prepared?.editor !== editor) prepared = { editor }
    const slot = prepared
    if (slot.pending || start < slot.refreshAt) return
    slot.refreshAt = start + 12_000
    slot.pending = orca.settings.get().then(settings =>
      settings.autoMinimize && settings.diffTarget === 'floating' ? windowTarget(shortcut(settings.minimizeShortcut)) : null
    ).catch(() => null).then(target => {
      slot.target = target
      slot.expires = start + 15_000
      slot.pending = null
      return target
    })
  }

  function invalidate(editor) {
    if (prepared?.editor === editor) prepared = undefined
  }

  async function minimize(editor, signal, current = () => true) {
    const cached = prepared?.editor === editor ? prepared : null
    const settings = await orca.settings.get()
    if (!settings.autoMinimize || settings.diffTarget !== 'floating' || !current()) return
    const key = shortcut(settings.minimizeShortcut)
    if (!key) throw new Error('Проверьте сочетание для сворачивания.')
    const valid = cached?.target && now() < cached.expires
    const target = valid ? cached.target : await cached?.pending ?? await windowTarget(key, signal)
    const { targetApp, display } = target
    if (!current() || (cached && prepared !== cached)) return
    let send
    if (display && key === 'Ctrl+Alt+A') {
      try {
        send = await direct(targetApp, signal, display)
        if (!send) return
      } catch {
        // Discovery failed before sending anything. Keep the CLI fallback.
      }
    }
    if (display && !send) await cliWindow(targetApp, signal)
    if (!await visible(editor.token, signal, 350, editor.panelId)) return
    if (!current() || (cached && (prepared !== cached || (valid && cached.target?.targetApp !== targetApp)))) return
    invalidate(editor)
    if (send) await send()
    else await invoke(['computer', 'hotkey', '--app', targetApp, '--window-index', '0', '--key', key,
      '--session', 'selective-stage', '--no-screenshot'], signal)
    return true
  }
  return { open, prepare, invalidate, minimize, checkTarget }
}
