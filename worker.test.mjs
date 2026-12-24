import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import activate from './worker.mjs'
import { reviewTab } from './review-tab.mjs'
import { activeHandle, terminalHostPids } from './terminal.mjs'
import { floatingEditor, focusedX11Window, x11Display } from './floating.mjs'
import { shortcut } from './shortcut.mjs'
import { locateLine, openSource } from './source.mjs'

async function setup(t, locate, now, floating, reveal) {
  const root = await mkdtemp(join(tmpdir(), 'selective-tab-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  git('init', '-qb', 'main')
  await writeFile(join(root, 'file'), 'staged\n')
  git('add', 'file')
  await writeFile(join(root, 'file'), 'worktree\n')
  const workspaceId = 'local-test'
  const handlers = new Map()
  const opened = []
  const events = []
  const host = { async call(name, params) {
    if (name === 'workspace.readContext') return { workspaceId }
    if (name === 'workspace.list') return { workspaces: [{ id: workspaceId, hostId: 'local', path: root }] }
    if (name === 'editor.open') {
      opened.push(params)
      return { opened: true }
    }
    assert.fail(name)
  } }
  const settings = { diffTarget: floating ? 'floating' : 'tab' }
  activate({ host, settings: { get: async key => settings[key] }, panels: {
    handle: (name, fn) => handlers.set(name, fn),
    post: (name, data) => events.push({ name, data })
  } }, locate, now, floating, reveal)
  const call = (name, data, surface = 'panel') => handlers.get(name)({ workspaceId, root, ...data },
    { panel: { id: surface, surface } })
  return { root, git, opened, events, call, host, workspaceId, settings }
}

test('identifies the frame from the host before requesting an editor document', async t => {
  const { call } = await setup(t)
  assert.equal(await call('surface'), 'panel')
  assert.equal(await call('surface', {}, 'editor'), 'editor')
})

test('opening a working file from a diff or tree leaves index, draft and floating window alone', async t => {
  const opened = []
  const { root, git, call, events, settings } = await setup(t, undefined, undefined, undefined, target => { opened.push(target) })
  const file = { path: 'file', area: 'unstaged' }
  await call('list')
  await call('drafts', { files: [{ root, path: file.path }] }, 'editor')
  await call('source', file)
  settings.treeEditor = 'source'
  await call('source', file, 'editor')
  await call('source', { ...file, position: { line: 1, column: 3 } }, 'editor')
  const expected = { file: join(root, 'file'), worktree: 'id:local-test' }
  assert.deepEqual(opened, [{ ...expected, editor: 'solid' }, expected, { ...expected, line: 1, column: 3 }])
  assert.deepEqual(events, [])
  assert.equal(git('show', ':file'), 'staged\n')
  assert.equal(await readFile(expected.file, 'utf8'), 'worktree\n')
  await assert.rejects(call('files', { area: file.area, paths: [file.path] }), /черновик/)
})

test('Source opens directly and Solid requires an available editor for the file type', async () => {
  const calls = []
  const target = { file: '/test/app one.php', worktree: 'id:test' }
  const native = ['file', 'open', '--path', target.file, '--worktree', target.worktree, '--focus']
  const plugin = { pluginKey: 'local.darcula-solid-syntax', status: 'running',
    customEditors: [{ id: 'solid', extensions: ['.php'] }] }
  const invoke = async args => {
    calls.push(args)
    return { plugins: [plugin] }
  }
  await openSource(target, undefined, invoke)
  assert.deepEqual(calls.splice(0), [native])
  const solid = { ...target, editor: 'solid' }
  await openSource(solid, undefined, invoke)
  assert.deepEqual(calls.splice(0), [['plugin', 'list'], ['plugin', 'open', plugin.pluginKey, '--editor', target.file]])
  for (const unavailable of [{ customEditors: [] }, { status: 'disabled', customEditors: plugin.customEditors }]) {
    Object.assign(plugin, unavailable)
    assert.match(await openSource(solid, undefined, invoke), /Orca/)
    assert.deepEqual(calls.splice(0), [['plugin', 'list'], native])
  }
  plugin.status = 'running'
  const openSolid = ['plugin', 'open', plugin.pluginKey, '--editor', target.file]
  assert.match(await openSource(solid, undefined, async args => {
    if (args[1] === 'open' && args[0] === 'plugin') {
      calls.push(args)
      throw Error('Editor unavailable')
    }
    return invoke(args)
  }), /Orca/)
  assert.deepEqual(calls.splice(0), [['plugin', 'list'], openSolid, native])
})

test('opening source refuses removed files, symlinks, invalid positions and unlisted paths', async t => {
  const { root, call } = await setup(t, undefined, undefined, undefined, () => assert.fail('unexpected open'))
  await call('list')
  const file = { path: 'file', area: 'unstaged' }
  await assert.rejects(call('source', { ...file, position: { line: -1, column: 0 } }), /позиция/)
  await assert.rejects(call('source', { ...file, path: '.git/config' }), /список/)
  await assert.rejects(call('source', { ...file, path: '../file' }), /путь/)
  await rm(join(root, 'file'))
  await assert.rejects(call('source', file), /нет в рабочей копии/)
  await symlink(join(root, '.git/config'), join(root, 'file'))
  await assert.rejects(call('source', file), /обычный файл/)
})

test('source positions follow shifted text and clamp deleted rows and columns', () => {
  const context = [null, 'class A', 'return value', 'end', null]
  const text = 'preamble\r\nreturn value\r\n<<<<<<< HEAD\r\nclass A\r\nreturn value\r\nend'
  assert.deepEqual(locateLine(text, { line: 2, column: 7, context }), { line: 5, column: 7 })
  assert.deepEqual(locateLine('a\nb', { line: 40, column: 50, context }), { line: 2, column: 2 })
})

function pollInput({ workspaceId, cwd, treeId, gitState }, current) {
  return { ifChanged: { workspaceId, cwd, treeId, gitState, current } }
}

test('poll skips unchanged trees and samples focus only once when switching', async t => {
  let samples = 0
  let cwd
  const { root, call } = await setup(t, async () => {
    samples++
    return cwd
  })
  cwd = root
  const poll = pollInput(await call('list'))
  samples = 0
  assert.equal(await call('list', poll), null)
  assert.equal(samples, 1)
  cwd = join(root, 'nested')
  await mkdir(cwd)
  const result = await call('list', poll)
  assert.equal(samples, 2)
  assert.equal(result.cwd, cwd)
  assert.equal(result.root, root)
  assert.ok(result.files.length)
  assert.equal((await call('list')).cwd, cwd)
})

test('one sidebar request checks focus at 100 ms intervals and returns on the first change', async t => {
  let samples = 0
  const { call, root } = await setup(t, async directory => {
    samples++
    return samples >= 3 ? join(directory, 'nested') : directory
  })
  await mkdir(join(root, 'nested'))
  const poll = pollInput(await call('list'))
  const result = await call('list', { ...poll, watch: true })
  assert.equal(samples, 3)
  assert.equal(result.cwd, join(root, 'nested'))
  assert.equal(await call('list', { ...pollInput(result), watch: true }), null)
  assert.equal(samples, 6)
})

test('external add and commit refresh both views on the next poll without changing cwd', async t => {
  const { call, git } = await setup(t, undefined, () => 0)
  const first = await call('list')
  assert.equal(first.total, 2)
  git('add', 'file')
  const staged = await call('list', pollInput(first))
  assert.deepEqual(staged.files.map(f => f.area), ['staged'])
  assert.equal(await call('list', pollInput(staged)), null)
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'external')
  const clean = await call('list', pollInput(staged))
  assert.equal(clean.total, 0)
  assert.deepEqual((await call('list', pollInput(staged), 'editor')).files, [])
  git('checkout', '-qb', 'another')
  assert.equal((await call('list', pollInput(clean))).branch, 'another')
})

test('worktree scans find new files, deletions and edits without running on every tick', async t => {
  let time = 0
  const { call, root } = await setup(t, undefined, () => time)
  const first = await call('list')
  await writeFile(join(root, 'added'), 'new')
  time += 100
  assert.equal(await call('list', pollInput(first)), null)
  time += 1500
  const next = await call('list', pollInput(first))
  assert.ok(next.files.some(f => f.path === 'added' && f.area === 'untracked'))
  await rm(join(root, 'added'))
  await writeFile(join(root, 'file'), 'staged\n')
  const forced = await call('list', { ...pollInput(next), force: true })
  assert.deepEqual(forced.files.map(f => f.area), ['staged'])
  time += 2000
  assert.equal(await call('list', pollInput(forced)), null)
})

test('line counts refresh without a status change or an index write', async t => {
  let time = 0
  const { call, root } = await setup(t, undefined, () => time)
  await writeFile(join(root, 'new'), 'first line\n')
  const first = await call('list')
  await writeFile(join(root, 'new'), 'first line\nsecond line\n')
  await writeFile(join(root, 'file'), 'worktree\nmore\n')
  time += 1600
  const next = await call('list', pollInput(first))
  assert.notEqual(next.treeId, first.treeId)
  assert.deepEqual(next.files.find(f => f.area === 'untracked').lines, { added: 2, removed: 0 })
  assert.deepEqual(next.files.find(f => f.area === 'unstaged').lines, { added: 2, removed: 1 })
  assert.deepEqual(next.files.find(f => f.area === 'staged').lines, { added: 1, removed: 0 })
  time += 1600
  assert.equal(await call('list', pollInput(next)), null)
})

test('an open diff notices changes with the same status, while the sidebar stays still', async t => {
  const { call, root, git } = await setup(t, undefined, () => 0)
  const first = await call('list')
  const file = { path: 'file', area: 'unstaged' }
  const review = await call('review', file, 'editor')
  const poll = pollInput(first, { ...file, stamp: review.stamp })
  assert.equal(await call('list', poll, 'editor'), null)
  await writeFile(join(root, 'file'), 'new content\n')
  assert.equal(await call('list', pollInput(first)), null)
  assert.equal((await call('list', poll, 'editor')).reviewChanged, true)
  const staged = pollInput(first, { ...file, area: 'staged' })
  assert.equal(await call('list', staged, 'editor'), null)
  git('add', 'file')
  await writeFile(join(root, 'file'), 'more edits\n')
  const updated = await call('list', staged, 'editor')
  assert.equal(updated.treeId, first.treeId)
  assert.equal(updated.reviewChanged, true)
})

test('linked worktrees watch their own index', async t => {
  let cwd
  const { root, git, call } = await setup(t, async () => cwd, () => 0)
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial')
  cwd = join(root, 'linked')
  git('worktree', 'add', '-qb', 'linked-branch', cwd)
  const first = await call('list')
  await writeFile(join(cwd, 'file'), 'linked change\n')
  git('-C', cwd, 'add', 'file')
  const next = await call('list', pollInput(first))
  assert.equal(next.root, cwd)
  assert.equal(next.branch, 'linked-branch')
  assert.deepEqual(next.files.map(f => f.area), ['staged'])
})

test('clicks reuse one native editor and deliver the exact area on cold and warm opens', async t => {
  const { root, git, call, opened, events, workspaceId } = await setup(t)
  const before = git('status', '--porcelain', '-uall')
  await call('open', { path: 'file', area: 'staged' })
  const token = await readFile(join(root, opened[0].path), 'utf8')
  const first = await call('list', { token }, 'editor')
  assert.deepEqual(first.selection, { workspaceId, root, path: 'file', area: 'staged', token })
  assert.equal((await call('list', {}, 'editor')).selection, null)
  assert.equal((await call('list', { token: 'another' }, 'editor')).selection, null)
  await call('open', { path: 'file', area: 'unstaged' })
  assert.deepEqual(opened[0], { workspaceId, path: '.git/Review.selective-stage' })
  assert.deepEqual(opened[1], opened[0])
  assert.deepEqual(events.at(-1), { name: 'selected', data: { ...first.selection, area: 'unstaged' } })
  assert.equal(git('status', '--porcelain', '-uall'), before)
})

test('only the focused matching floating diff refreshes window discovery while polling', async t => {
  const checks = []
  const { call } = await setup(t, undefined, undefined, {
    open: async () => ({ panelId: 'editor', token: 'float' }),
    prepare: view => checks.push(view)
  })
  const file = { path: 'file', area: 'unstaged' }
  await call('open', file)
  const tree = await call('list', { token: 'float' }, 'editor')
  const poll = (current, token = 'float', surface = 'editor') =>
    call('list', { token, ifChanged: { ...tree, current: { ...file, focused: true, ...current } } }, surface)
  await poll({ focused: false })
  await poll({ area: 'staged' })
  await poll({}, 'other')
  await poll({}, 'float', 'panel')
  assert.equal(checks.length, 1)
  await poll({})
  assert.equal(checks.length, 2)
  assert.equal(checks[0], checks[1])
})

test('stage starts minimizing before repository lookup completes and notifies the tree only after writing', async t => {
  let count = 0
  let blocked
  const { call, events, opened, git } = await setup(t, async () => blocked, undefined, {
    open: async () => ({ panelId: 'editor', token: 'float' }),
    async minimize() {
      count++
      return true
    }
  })
  const file = { path: 'file', area: 'unstaged' }
  assert.equal((await call('open', file)).floating, true)
  assert.equal(opened.length, 0)
  assert.equal((await call('list', { token: 'float' }, 'editor')).selection.path, 'file')
  assert.equal((await call('list', { token: 'other' }, 'editor')).selection, null)
  const { revision } = await call('review', file, 'editor')
  const draft = JSON.stringify({ values: ['partial\n'] })
  await assert.rejects(call('apply', { ...file, revision, draft: '{' }, 'editor'))
  assert.equal(count, 0)
  let resume
  blocked = new Promise(resolve => { resume = resolve })
  const result = call('apply', { ...file, revision, draft }, 'editor')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(count, 1)
  assert.equal(git('show', ':file'), 'staged\n')
  assert.ok(!events.some(event => event.name === 'index.changed'))
  resume()
  assert.deepEqual(await result, { ok: true })
  assert.equal(events.at(-1).data.staged, true)
  assert.equal(git('show', ':file'), 'partial\n')
  assert.equal(count, 1)
  const action = { paths: ['file'], area: 'unstaged' }
  await call('files', action)
  await call('files', { ...action, area: 'staged' }, 'editor')
  assert.equal(count, 1)
  await call('files', { ...action, area: 'untracked' }, 'editor')
  assert.equal(count, 2)
})

test('stage and advance writes the index and refreshes the tree without minimizing the diff', async t => {
  let toggles = 0
  const { call, events, git, root, workspaceId } = await setup(t, undefined, undefined, {
    open: async () => ({ panelId: 'editor', token: 'float' }),
    async minimize() { toggles++ }
  })
  const file = { path: 'file', area: 'unstaged' }
  await call('open', file)
  const { revision } = await call('review', file, 'editor')
  const draft = JSON.stringify({ values: ['partial\n'] })
  assert.deepEqual(await call('apply', { ...file, revision, draft, keepOpen: true }, 'editor'), { ok: true })
  assert.equal(git('show', ':file'), 'partial\n')
  assert.equal(await readFile(join(root, file.path), 'utf8'), 'worktree\n')
  assert.deepEqual(events.at(-1), { name: 'index.changed', data: { workspaceId, root, source: 'editor' } })
  assert.equal(toggles, 0)
})

test('a stale draft restores only the same hidden diff and signals failure without an index update', async t => {
  let sent = true
  const { call, events, host, git } = await setup(t, undefined, undefined, {
    open: async () => ({ panelId: 'editor', token: 'float' }),
    minimize: async () => sent
  })
  const file = { path: 'file', area: 'unstaged' }
  await call('open', file)
  const actions = []
  const original = host.call
  host.call = async (name, args) => {
    if (name === 'commands.run') return actions.push(args.action)
    return original(name, args)
  }
  const stale = { ...file, revision: '0'.repeat(64), draft: JSON.stringify({ values: ['partial\n'] }) }
  await assert.rejects(call('apply', stale, 'editor'), /изменились/)
  assert.deepEqual(actions, ['floatingWorkspace.maximize'])
  assert.equal(events.at(-1).name, 'stage.failed')
  assert.equal(events.at(-1).data.path, 'file')
  sent = false
  await assert.rejects(call('apply', stale, 'editor'), /изменились/)
  assert.equal(actions.length, 1)
  assert.ok(!events.some(event => event.name === 'index.changed'))
  assert.equal(git('show', ':file'), 'staged\n')
})

test('a failed toggle preserves the Git result and a failed floating open falls back to the project', async t => {
  let opens = 0
  let toggles = 0
  const { call, opened, git } = await setup(t, undefined, undefined, {
    async open() {
      if (opens++) throw new Error('unavailable')
      return { panelId: 'editor', token: 'float' }
    },
    async minimize() { toggles++; throw new Error('unavailable') }
  })
  const file = { path: 'file', area: 'unstaged' }
  await call('open', file)
  const action = { paths: ['file'], area: 'unstaged' }
  const saved = await call('files', action, 'editor')
  assert.ok(saved.ok && saved.warning)
  assert.equal(git('show', ':file'), 'worktree\n')
  assert.ok((await call('open', { ...file, area: 'staged' })).fallback)
  assert.equal(opened[0].path, '.git/Review.selective-stage')
  await call('files', { ...action, area: 'staged' }, 'editor')
  await call('files', { ...action, area: 'untracked' }, 'editor')
  assert.equal(toggles, 1)
})

test('an empty overlay needs a visible matching document and only its temporary page is closed', async t => {
  const { root } = await setup(t)
  const calls = []
  let ready
  let opened = 0
  const panel = { surface: 'editor', id: 'editor' }
  const orca = {
    host: { call: async () => {} },
    panels: {
      handle: (_, fn) => { ready = fn },
      post(_, check) {
        ready({ ...check, token: 'wrong' }, { panel })
        ready(check, { panel: { ...panel, surface: 'panel' } })
        if (opened === 2) ready(check, { panel })
      }
    }
  }
  const view = floatingEditor(orca, async args => {
    calls.push(args)
    if (args[0] === 'file') {
      opened++
      return { opened: true, worktree: 'global-floating-terminal' }
    }
    return { browserPageId: 'temporary' }
  }, root, 15)
  const editor = await view.open()
  assert.notEqual(editor.token, (await reviewTab(root)).token)
  assert.equal(editor.panelId, 'editor')
  assert.deepEqual(calls.map(args => args[1]), ['open', 'create', 'open', 'close'])
  assert.ok(calls.every(args => args.includes('id:global-floating-terminal')))
  assert.equal(calls[1].at(-1), 'about:blank')
  assert.deepEqual(calls[3].slice(-2), ['--page', 'temporary'])
})

test('long reviews reuse a fresh check during renewal and discard it on blur', async () => {
  const editor = { panelId: 'editor', token: 'test' }
  const app = { pid: 123 }
  let time = 0
  let checks = 0
  let sent = 0
  let ready, pending, blur
  const view = floatingEditor({
    settings: { get: async () => ({ autoMinimize: true, diffTarget: 'floating', minimizeShortcut: 'Ctrl+Alt+A' }) },
    panels: {
      handle: (_, fn) => { ready = fn },
      post(_, check) {
        if (blur) view.invalidate(editor)
        ready(check, { panel: { id: editor.panelId, surface: 'editor' } })
      }
    }
  }, async args => {
    if (args[0] === 'status') return { app }
    if (args[1] === 'hotkey') { sent++; return }
    assert.equal(args[1], 'list-windows')
    checks++
    if (pending) await pending
    return { windows: [{ index: 0, app }] }
  }, undefined, undefined, () => time)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  for (; time < 60_000; time += 1000) {
    view.prepare(editor)
    await tick()
  }
  assert.equal(checks, 5)
  let finish
  pending = new Promise(resolve => { finish = resolve })
  view.prepare(editor)
  await tick()
  const saving = view.minimize(editor)
  await tick()
  assert.equal(checks, 6)
  assert.equal(sent, 1)
  finish()
  await saving
  await tick()
  view.prepare(editor)
  await tick()
  assert.equal(checks, 7)
  blur = true
  await view.minimize(editor)
  assert.equal(sent, 1)
  blur = false
  await view.minimize(editor)
  assert.equal(checks, 8)
  assert.equal(sent, 2)
})

test('a worker without DISPLAY uses only its own active local X11 session', async () => {
  const session = 'User=1000\nType=x11\nRemote=no\nActive=yes\nDisplay=:5.0\n'
  const query = (response, env = {}) => x11Display(undefined, env, 1000, async (bin, args) => {
    assert.equal(bin, 'loginctl')
    if (args[0] === 'show-user') return { stdout: 'c2\n' }
    assert.equal(args[1], 'c2')
    return { stdout: response }
  })
  assert.equal(await query(session), ':5.0')
  assert.equal(await query(session, { WAYLAND_DISPLAY: 'wayland-0' }), null)
  assert.equal(await query(session, { DISPLAY: ':7' }), ':7')
  for (const replacement of ['User=1001', 'Type=wayland', 'Remote=yes', 'Active=no', 'Display=remote:1']) {
    assert.equal(await query(session + replacement + '\n'), null)
  }
})

test('the X11 shortcut targets the exact focused Orca window and rejects another app', async () => {
  const calls = []
  let visible = '456\n'
  const exec = async (bin, args, options) => {
    assert.equal(bin, 'xdotool')
    assert.equal(options.env.DISPLAY, ':5')
    if (args[0] === 'search') return { stdout: visible }
    if (args[0] === 'getwindowfocus') return { stdout: '123\nWINDOW=456\nX=0\n' }
    calls.push(args)
  }
  assert.equal(await focusedX11Window('pid:999', undefined, ':5', exec), null)
  const send = await focusedX11Window('pid:123', undefined, ':5', exec)
  visible += '789\n'
  assert.equal(await focusedX11Window('pid:123', undefined, ':5', exec), null)
  assert.equal(calls.length, 0)
  await send()
  assert.deepEqual(calls, [['key', '--window', '456', '--delay', '3', 'ctrl+alt+a']])
})

test('a late focus reply cannot minimize a replacement diff, and an uncertain key press is never repeated', async () => {
  const editor = { panelId: 'editor', token: 'test' }
  const app = { pid: 123 }
  let ready, valid, sent = 0, cli = 0
  const view = floatingEditor({
    settings: { get: async () => ({ diffTarget: 'floating', autoMinimize: true, minimizeShortcut: 'Ctrl+Alt+A' }) },
    panels: {
      handle: (_, fn) => { ready = fn },
      post(_, check) {
        if (valid === 'switch') valid = false
        ready(check, { panel: { id: editor.panelId, surface: 'editor' } })
      }
    }
  }, async args => {
    if (args[0] === 'status') return { app }
    if (args[1] === 'list-windows') return { windows: [{ index: 0, app }] }
    cli++
  }, undefined, undefined, Date.now, async () => async () => {
    sent++
    throw Error('uncertain')
  }, async () => ':5')
  valid = 'switch'
  await view.minimize(editor, undefined, () => Boolean(valid))
  assert.equal(sent, 0)
  await assert.rejects(view.minimize(editor), /uncertain/)
  assert.equal(sent, 1)
  assert.equal(cli, 0)
})

test('a configured chord is sent only to a single visible Orca window with the same focused diff', async () => {
  const settings = { diffTarget: 'floating', autoMinimize: true, minimizeShortcut: 'ctrl + Shift + f8' }
  let ready
  let focused = false
  const panel = { surface: 'editor', id: 'editor' }
  const orca = {
    settings: { get: async () => settings },
    panels: {
      handle: (_, fn) => { ready = fn },
      post(_, check) {
        assert.ok(check.focused)
        ready(check, { panel: { ...panel, id: 'other' } })
        if (focused) ready(check, { panel })
      }
    }
  }
  const sent = []
  const discovery = []
  const app = { pid: 123 }
  const windows = [{ index: 0, app, isMinimized: false, isOffscreen: false }]
  const view = floatingEditor(orca, async args => {
    if (args[0] === 'status') {
      discovery.push('status')
      return { app }
    }
    if (args[1] === 'list-windows') {
      discovery.push('list-windows')
      return { windows }
    }
    sent.push(args)
  })
  const editor = { panelId: 'editor', token: 'test' }
  await view.minimize(editor)
  focused = true
  settings.autoMinimize = false
  await view.minimize(editor)
  settings.autoMinimize = true
  windows.push({ index: 1, app })
  await assert.rejects(view.minimize(editor))
  windows.pop()
  assert.equal(sent.length, 0)
  discovery.length = 0
  settings.minimizeShortcut = 'Ctrl+Alt+A'
  view.prepare(editor)
  view.prepare(editor)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(discovery, ['status', 'list-windows'])
  assert.equal(sent.length, 0)
  settings.minimizeShortcut = 'ctrl + Shift + f8'
  await view.minimize(editor)
  assert.deepEqual(discovery, ['status', 'list-windows'])
  assert.deepEqual(sent, [['computer', 'hotkey', '--app', 'pid:123', '--window-index', '0',
    '--key', 'Ctrl+Shift+F8', '--session', 'selective-stage', '--no-screenshot']])
  view.prepare(editor)
  await new Promise(resolve => setImmediate(resolve))
  view.invalidate(editor)
  discovery.length = 0
  focused = false
  await view.minimize(editor)
  assert.deepEqual(discovery, ['status', 'list-windows'])
  assert.equal(sent.length, 1)
  assert.equal(shortcut('Ctrl+Alt+A'), 'Ctrl+Alt+A')
  for (const invalid of ['a', '--restore-window', 'Ctrl++A', 'Alt+Alt+A', 'Ctrl+X Ctrl+V', 'Ctrl+']) {
    assert.equal(shortcut(invalid), null)
  }
})

test('refuses stale workspace, invalid input and failed editor opens without broadcasting', async t => {
  const { call, opened, host, events } = await setup(t)
  const file = { path: 'file', area: 'unstaged' }
  await assert.rejects(call('open', { ...file, workspaceId: 'old' }), /workspace/)
  await assert.rejects(call('open', { ...file, path: '../file' }), /путь/)
  await assert.rejects(call('open', { ...file, area: 'bad' }))
  assert.equal(opened.length, 0)
  const original = host.call
  host.call = (name, input) => {
    if (name === 'editor.open') throw new Error('not_permitted')
    return original(name, input)
  }
  await assert.rejects(call('open', file), /not_permitted/)
  assert.equal((await call('list')).selection, null)
  assert.equal(events.length, 0)
})

test('folder fallback is ignored and cannot overwrite existing files or follow links', async t => {
  const { root, git } = await setup(t)
  const dir = join(root, 'sub')
  await mkdir(dir)
  const before = git('status', '--porcelain', '-uall')
  const tab = await reviewTab(dir)
  assert.deepEqual(await reviewTab(dir), tab)
  assert.equal(git('status', '--porcelain', '-uall'), before)
  const path = join(dir, tab.path)
  await writeFile(path, 'keep')
  await assert.rejects(reviewTab(dir), /занят/)
  assert.equal(await readFile(path, 'utf8'), 'keep')
  if (process.platform !== 'win32') {
    await rm(path)
    await symlink(join(root, 'file'), path)
    await assert.rejects(reviewTab(dir), /занят/)
    assert.equal(await readFile(join(root, 'file'), 'utf8'), 'worktree\n')
  }
})

test('sidebar respects editor drafts and notifies the other view after staging', async t => {
  const { call, events, workspaceId, git, root } = await setup(t)
  const action = { paths: ['file'], area: 'unstaged' }
  await call('drafts', { files: [{ root, path: 'file' }] }, 'editor')
  await assert.rejects(call('files', action), /черновик/)
  assert.equal(git('show', ':file'), 'staged\n')
  await call('drafts', { files: [] }, 'editor')
  await call('files', action)
  assert.equal(git('show', ':file'), 'worktree\n')
  assert.deepEqual(events.at(-1), { name: 'index.changed', data: { workspaceId, root, source: 'panel' } })
})

test('Linux terminal discovery keeps old and new Orca hosts across upgrades', { skip: process.platform !== 'linux' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'selective-host-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const daemon = join(root, 'daemon')
  const proc = join(root, 'proc')
  await mkdir(daemon)
  async function host(name, pid, exe) {
    await writeFile(join(daemon, name), JSON.stringify({ pid }))
    const dir = join(proc, String(pid))
    await mkdir(dir, { recursive: true })
    await symlink('/bin/' + exe, join(dir, 'exe'))
  }
  await host('pty-host-v1.pid', 101, 'orca-terminal-host (deleted)')
  await host('pty-host-v2.pid', 202, 'orca-terminal-host')
  await host('daemon-v75.pid', 303, 'orca-terminal-host')
  await host('pty-host-v3.pid', 404, 'other-terminal-host')
  await writeFile(join(daemon, 'pty-host-v4.pid'), '{"pid":505}')
  await writeFile(join(daemon, 'pty-host-v5.pid'), '{')
  assert.deepEqual(new Set(await terminalHostPids(daemon, proc)), new Set([101, 202]))
  await rm(join(daemon, 'pty-host-v1.pid'))
  assert.deepEqual(await terminalHostPids(daemon, proc), [202])
})

test('focus follows the active leaf of the selected tab, independent of titles and list order', () => {
  const directory = '/example'
  const group = { type: 'group', activeTabId: 'split', tabs: [
    { tabId: 'background', activeLeafId: 'a' }, { tabId: 'split', activeLeafId: 'c' }
  ] }
  const layout = {
    visualLayouts: [{ worktreePath: directory, root: group }],
    terminals: ['a', 'b', 'c'].map(leafId => ({
      handle: 'term_' + leafId, tabId: leafId === 'a' ? 'background' : 'split', leafId,
      worktreePath: directory, connected: true, executionHostId: 'local'
    }))
  }
  assert.equal(activeHandle(layout, directory), 'term_c')
  group.tabs[1].activeLeafId = 'b'
  assert.equal(activeHandle(layout, directory), 'term_b')
  layout.terminals[1].connected = false
  assert.equal(activeHandle(layout, directory), null)
  assert.equal(activeHandle(layout, '/elsewhere'), null)
})

test('switching repositories inside one workspace isolates matching filenames, drafts and writes', async t => {
  let cwd
  const first = await setup(t, async () => cwd)
  const second = await setup(t)
  const file = { path: 'file', area: 'unstaged' }
  cwd = first.root
  await first.call('open', file)
  await first.call('drafts', { files: [{ root: first.root, path: 'file' }] }, 'editor')
  cwd = join(second.root, 'nested')
  await mkdir(cwd)
  second.git('symbolic-ref', 'HEAD', 'refs/heads/another')
  const list = await first.call('list')
  assert.equal(list.cwd, cwd)
  assert.equal(list.root, second.root)
  assert.equal(list.branch, 'another')
  assert.equal(list.selection, null)
  const action = { paths: ['file'], area: 'unstaged' }
  const draft = { ...file, revision: '0'.repeat(64), draft: '{}' }
  for (const [name, data] of [['review', file], ['apply', draft], ['open', file], ['source', file], ['files', action]]) {
    await assert.rejects(first.call(name, data), /репозиторий изменился/)
  }
  assert.equal(first.git('show', ':file'), 'staged\n')
  assert.equal(second.git('show', ':file'), 'staged\n')
  await first.call('files', { ...action, root: list.root })
  assert.equal(second.git('show', ':file'), 'worktree\n')
  cwd = first.root
  await assert.rejects(first.call('files', action), /черновик/)
  assert.equal(first.git('show', ':file'), 'staged\n')
})
