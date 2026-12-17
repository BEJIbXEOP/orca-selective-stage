import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import activate from './worker.mjs'
import { reviewTab } from './review-tab.mjs'
import { activeHandle } from './terminal.mjs'

async function setup(t, locate, now) {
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
  activate({ host, panels: {
    handle: (name, fn) => handlers.set(name, fn),
    post: (name, data) => events.push({ name, data })
  } }, locate, now)
  const call = (name, data, surface = 'panel') => handlers.get(name)({ workspaceId, root, ...data },
    { panel: { id: surface, surface } })
  return { root, git, opened, events, call, host, workspaceId }
}

test('identifies the frame from the host before requesting an editor document', async t => {
  const { call } = await setup(t)
  assert.equal(await call('surface'), 'panel')
  assert.equal(await call('surface', {}, 'editor'), 'editor')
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
  for (const [name, data] of [['review', file], ['apply', file], ['open', file], ['files', action]]) {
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
