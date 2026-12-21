import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { applyFile, changeFiles, listFiles, reviewFile } from './git.mjs'

async function repository(t) {
  const root = await mkdtemp(join(tmpdir(), 'selective-stage-test-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString()
  const put = (path, content) => writeFile(join(root, path), content)
  const get = (path) => readFile(join(root, path), 'utf8')
  const review = (path = 'file') => reviewFile(root, path)
  function apply(view, values, options) {
    return applyFile(root, {
      path: view.file.path, revision: view.revision, values,
      resolved: view.sections.map(() => true), ...options
    })
  }
  async function commit(text) {
    await put('file', text)
    git('add', 'file')
    git('commit', '-qm', 'change file')
  }
  git('init', '-qb', 'main')
  git('config', 'user.name', 'Selective Stage')
  git('config', 'user.email', 'test@example.invalid')
  return { root, git, put, get, review, apply, commit }
}

const edits = (view, map) => view.sections.map((section) => normalize(map(section) ?? section.result))
const normalize = (text) => text.replace(/\r\n?/g, '\n')

test('tree counts separate staged from unstaged lines for the same path and handle deletions', async t => {
  const { root, git, put } = await repository(t)
  const name = 'путь\tс\nпробелом'
  await put(name, 'one\ntwo\nthree\n')
  await put('deleted', 'a\nb')
  git('add', '--', name, 'deleted')
  assert.deepEqual((await listFiles(root)).files.find(f => f.path === name).lines, { added: 3, removed: 0 })
  git('commit', '-qm', 'initial')
  await put(name, 'ONE\ntwo\nthree\nfour\n')
  git('add', '--', name)
  await put(name, 'ONE\nfour\n')
  await unlink(join(root, 'deleted'))
  const index = git('ls-files', '--stage')
  const { files } = await listFiles(root)
  assert.deepEqual(files.find(f => f.path === name && f.area === 'staged').lines, { added: 2, removed: 1 })
  assert.deepEqual(files.find(f => f.path === name && f.area === 'unstaged').lines, { added: 0, removed: 2 })
  assert.deepEqual(files.find(f => f.path === 'deleted').lines, { added: 0, removed: 2 })
  assert.equal(git('ls-files', '--stage'), index)
})

test('new files count trailing lines, refresh cached counts and skip binary data and links', async t => {
  const { root, put, git } = await repository(t)
  const cache = new Map()
  await put('lines', 'one\r\n\r\ntwo')
  await put('empty', '')
  await put('binary', 'one\0two\n')
  if (process.platform !== 'win32') await symlink('lines', join(root, 'link'))
  const scan = async () => Object.fromEntries((await listFiles(root, undefined, cache)).files.map(f => [f.path, f]))
  const files = await scan()
  assert.deepEqual(files.lines.lines, { added: 3, removed: 0 })
  assert.deepEqual(files.empty.lines, { added: 0, removed: 0 })
  assert.equal(files.binary.binary, true)
  assert.equal(files.binary.lines, undefined)
  assert.equal(files.link?.lines, undefined)
  assert.equal(git('ls-files'), '')
  assert.deepEqual(await scan(), files)
  await put('lines', 'one\n')
  git('add', 'binary')
  const changed = await scan()
  assert.deepEqual(changed.lines.lines, { added: 1, removed: 0 })
  assert.equal(changed.binary.binary, true)
  assert.equal(cache.has(join(root, 'binary')), false)
})

test('stage and unstage never change unselected descendants of a replaced file', async t => {
  const { root, git, put, commit } = await repository(t)
  await commit('original\n')
  await unlink(join(root, 'file'))
  await mkdir(join(root, 'file'))
  await put('file/extra', 'not selected\n')
  const original = git('ls-files', '--stage')
  await assert.rejects(changeFiles(root, 'unstaged', ['file']), { code: 'conflict' })
  assert.equal(git('ls-files', '--stage'), original)
  git('add', '-A')
  const replaced = git('ls-files', '--stage')
  await assert.rejects(changeFiles(root, 'staged', ['file']), { code: 'conflict' })
  assert.equal(git('ls-files', '--stage'), replaced)
  await changeFiles(root, 'staged', ['file', 'file/extra'])
  assert.equal(git('ls-files', '--stage'), original)
})

test('a file replacing a directory cannot evict other paths from the index', async t => {
  const { root, git, put } = await repository(t)
  await mkdir(join(root, 'folder'))
  await put('folder/entry', 'keep\n')
  git('add', 'folder')
  git('commit', '-qm', 'folder')
  await rm(join(root, 'folder'), { recursive: true })
  await put('folder', 'new file')
  await assert.rejects(changeFiles(root, 'untracked', ['folder']), { code: 'conflict' })
  assert.equal(git('show', ':folder/entry'), 'keep\n')
})

test('unchanged context keeps isolated CR and mixed line endings byte-for-byte', async t => {
  const { git, put, review, apply, commit } = await repository(t)
  git('config', 'core.autocrlf', 'false')
  const context = 'a\rb\nc\r\nd\n'
  await commit(context + 'before\n')
  await put('file', context + 'after\n')
  const view = await review()
  await apply(view, edits(view, s => s.block ? s.right : s.result))
  assert.equal(git('show', ':file'), context + 'after\n')
})

test('manual edits keep mixed terminators or refuse an ambiguous conversion', async t => {
  const { git, put, review, apply, commit } = await repository(t)
  git('config', 'core.autocrlf', 'false')
  await commit('a\rb\r\nc\n')
  await put('file', 'A\rB\r\nC\n')
  const view = await review()
  await assert.rejects(apply(view, ['A\nc\n']), /окончания строк/)
  assert.equal(git('show', ':file'), 'a\rb\r\nc\n')
  await apply(view, ['A\nb\nc\n'])
  assert.equal(git('show', ':file'), 'A\rb\r\nc\n')
})

test('unstage ignores large and independently changing worktree contents', async t => {
  const { root, git, commit, put, get, apply } = await repository(t)
  await commit('before\n')
  await put('file', 'staged\n')
  git('add', 'file')
  await put('file', 'A'.repeat(400000))
  const view = await reviewFile(root, 'file', undefined, 'staged')
  await put('file', 'independent\n')
  await apply(view, ['before\n'], { area: 'staged' })
  assert.equal(git('show', ':file'), 'before\n')
  assert.equal(await get('file'), 'independent\n')
})

for (const size of [7, 5, 12]) {
  test('merge accepts Markdown and refuses real markers of size ' + size, async t => {
    const { git, put, get, review, apply, commit } = await repository(t)
    await put('.gitattributes', 'file conflict-marker-size=' + size + '\n')
    git('add', '.gitattributes')
    const header = 'Heading\n=======\n\n'
    await commit(header + 'base\n')
    git('checkout', '-qb', 'side')
    await commit(header + 'theirs\n')
    git('checkout', '-q', 'main')
    await commit(header + 'ours\n')
    assert.throws(() => git('merge', 'side'), { status: 1 })
    const view = await review()
    const raw = await get('file')
    assert.ok(raw.includes('<'.repeat(size) + ' HEAD'))
    await assert.rejects(apply(view, edits(view, s => s.block ? raw : s.result)), /маркеры/)
    assert.equal(await get('file'), raw)
    await apply(view, edits(view, s => s.left))
    assert.equal(git('show', ':file'), header + 'ours\n')
    assert.equal(git('ls-files', '-u'), '')
  })
}

test('reviews the index against the worktree and preserves neighboring staged edits on apply', async (t) => {
  const { git, put, get, review, apply, commit } = await repository(t)
  await commit('first\ntimeout=15\nthird\nfourth\nfifth\n')
  await put('file', 'FIRST\ntimeout=20\nTHIRD\nfourth\nfifth\n')
  git('add', 'file')
  const work = 'FIRST\ntimeout=30\nTHIRD\nfourth\nFIFTH\n'
  await put('file', work)
  const initialIndex = git('show', ':file')
  const view = await review()
  assert.match(view.sections.map(s => s.result).join(''), /timeout=20/)
  assert.match(view.sections.map(s => s.right).join(''), /timeout=30/)
  assert.equal(git('show', ':file'), initialIndex)
  assert.equal(await get('file'), work)
  await apply(view, edits(view, (section) => section.result
    .replace('timeout=20', 'timeout=35')
    .replace('fourth', 'edited by hand')))
  assert.equal(git('show', ':file'), 'FIRST\ntimeout=35\nTHIRD\nedited by hand\nfifth\n')
  assert.equal(await get('file'), work)
})

test('compact stage picks preserve mixed line endings, skipped blocks and manual edits', async t => {
  const { commit, put, review, apply, git } = await repository(t)
  const middle = 'unchanged\n'.repeat(5000)
  await commit('before\r\n' + middle + 'keep\nseparator\nold\n')
  await put('file', 'after\r\n' + middle + 'skip\nseparator\nnew\n')
  const view = await review()
  await apply(view, [true, false, false, false, 'manual\n'])
  assert.equal(git('show', ':file'), 'after\r\n' + middle + 'keep\nseparator\nmanual\n')
})

test('applies one block, then ignores an abandoned draft for another block', async (t) => {
  const { git, put, get, review, apply, commit } = await repository(t)
  await commit('left\ncommon\nright\n')
  await put('file', 'LEFT\ncommon\nRIGHT\n')
  const view = await review()
  assert.equal(view.sections.filter((section) => section.block).length, 2)
  await apply(view, edits(view, ({ right }) => right.startsWith('LEFT') ? right : undefined))
  assert.equal(git('show', ':file'), 'LEFT\ncommon\nright\n')
  await review()
  assert.equal(git('show', ':file'), 'LEFT\ncommon\nright\n')
  assert.equal(await get('file'), 'LEFT\ncommon\nRIGHT\n')
})

test('adds an untracked file in an unborn repository while honoring Git clean conversion', async (t) => {
  const { git, put, get, review, apply } = await repository(t)
  await put('.gitattributes', 'new text eol=crlf\n')
  await put('new', 'first\r\nsecond\r\n')
  const view = await review('new')
  assert.equal(view.sections[0].result, '')
  assert.equal(view.sections[0].right, 'first\nsecond\n')
  assert.equal(git('ls-files'), '')
  await apply(view, ['second\n'])
  assert.equal(git('show', ':new'), 'second\n')
  assert.equal(await get('new'), 'first\r\nsecond\r\n')
})

test('stages a deletion without writing the working tree', async (t) => {
  const { root, git, review, apply, commit } = await repository(t)
  await commit('delete me\n')
  await unlink(join(root, 'file'))
  const view = await review()
  await apply(view, [''])
  assert.equal(git('ls-files', 'file'), '')
})

test('preserves executable mode on a new file and uses the linked worktree index', {
  skip: process.platform === 'win32'
}, async (t) => {
  const { root, git, commit } = await repository(t)
  await commit('original\n')
  const linked = join(root, 'linked')
  git('worktree', 'add', '-qb', 'side', linked)
  const script = join(linked, 'script')
  await writeFile(script, '#!/bin/sh\nexit 0\n')
  await chmod(script, 0o755)
  const view = await reviewFile(linked, 'script')
  await applyFile(linked, {
    path: 'script', revision: view.revision, values: ['#!/bin/sh\nexit 0\n']
  })
  const indexed = execFileSync('git', ['ls-files', '--stage', 'script'], { cwd: linked }).toString()
  assert.match(indexed, /^100755 /)
  assert.equal(git('ls-files', 'script'), '')
})

test('refuses stale drafts and leaves other Git locks alone', async (t) => {
  const { git, put, get, review, apply, commit } = await repository(t)
  await commit('base\n')
  await put('file', 'one\n')
  const stale = await review()
  await put('file', 'two\n')
  await assert.rejects(apply(stale, ['one\n']), { code: 'conflict' })
  const latest = await review()
  await put('.git/index.lock', 'external Git')
  await assert.rejects(apply(latest, ['two\n']), { code: 'conflict' })
  assert.equal(await get('.git/index.lock'), 'external Git')
  assert.equal(git('show', ':file'), 'base\n')
})

test('resolves a real conflict with both sides and manual edits under one confirmation', async (t) => {
  const { root, git, get, review, apply, commit } = await repository(t)
  await commit('local original\nkeep 1\nkeep 2\nbase conflict\nkeep 3\nkeep 4\nexternal original\n')
  git('checkout', '-qb', 'external')
  await commit('local original\nkeep 1\nkeep 2\nexternal option\nkeep 3\nkeep 4\nexternal edit\n')
  git('checkout', '-q', 'main')
  await commit('local edit\nkeep 1\nkeep 2\nlocal option\nkeep 3\nkeep 4\nexternal original\n')
  git('config', 'merge.conflictStyle', 'diff3')
  assert.throws(() => git('merge', 'external'), { status: 1 })

  const before = await get('file')
  const view = await review()
  assert.equal((await listFiles(root)).files[0].conflict, true)
  assert.equal(view.sections.filter((section) => section.block).length, 1)
  assert.equal(view.sections.map((section) => section.left).join(''), git('show', ':2:file'))
  assert.equal(view.sections.map((section) => section.right).join(''), git('show', ':3:file'))
  const values = edits(view, (section) => section.block ? section.left + section.right + 'manual\n' : undefined)
  await assert.rejects(apply(view, values, { resolved: [] }), /Разберите все блоки/)
  assert.equal(await get('file'), before)
  assert.match(git('ls-files', '-u'), /\tfile/)
  await apply(view, values)
  const expected = 'local edit\nkeep 1\nkeep 2\nlocal option\nexternal option\nmanual\nkeep 3\nkeep 4\nexternal edit\n'
  assert.equal(git('show', ':file'), expected)
  assert.equal(await get('file'), expected)
  assert.equal(git('ls-files', '-u'), '')
  assert.equal(await review(), null)
})

test('can accept deletion in a modify/delete conflict', async (t) => {
  const { root, git, get, review, apply, commit } = await repository(t)
  await commit('initial\n')
  git('checkout', '-qb', 'external')
  git('rm', 'file')
  git('commit', '-qm', 'delete')
  git('checkout', '-q', 'main')
  await commit('local edit\n')
  assert.throws(() => git('merge', 'external'), { status: 1 })
  const view = await review()
  assert.equal(view.rightMissing, true)
  assert.equal(view.sections[0].left, 'local edit\n')
  await apply(view, [''], { remove: true })
  assert.equal(git('ls-files', 'file'), '')
  await assert.rejects(get('file'), { code: 'ENOENT' })
  assert.deepEqual((await listFiles(root)).files.map(file => file.area), ['staged'])
})

test('partially unstages the index without touching independent working edits', async (t) => {
  const { root, git, commit, put, get, apply } = await repository(t)
  await commit('before\nkeep\nold\n')
  await put('file', 'after\nkeep\nnew\n')
  git('add', 'file')
  await put('file', 'working\nkeep\nnew\n')
  assert.deepEqual((await listFiles(root)).files.map(f => f.area), ['unstaged', 'staged'])
  const view = await reviewFile(root, 'file', undefined, 'staged')
  assert.equal(view.sections[0].result, 'after\n')
  assert.equal(view.sections[0].right, 'before\n')
  await apply(view, ['before\n', 'keep\n', 'new\n'], { area: 'staged' })
  assert.equal(git('show', ':file'), 'before\nkeep\nnew\n')
  assert.equal(await get('file'), 'working\nkeep\nnew\n')
})

test('whole-file operations are atomic, literal and support unborn HEAD', async (t) => {
  const { root, git, put, get } = await repository(t)
  const paths = ['a b', 'file[1]', '-test']
  for (const path of paths) await put(path, 'text')
  await put('file1', 'unrelated')
  await changeFiles(root, 'untracked', paths)
  assert.deepEqual(git('ls-files').trim().split('\n'), [...paths].sort())
  await assert.rejects(changeFiles(root, 'staged', [...paths, 'missing']), { code: 'conflict' })
  assert.equal(git('show', ':a b'), 'text')
  await changeFiles(root, 'staged', paths)
  assert.equal(git('ls-files'), '')
  assert.equal(await get('a b'), 'text')
})
