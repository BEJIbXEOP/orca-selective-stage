import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { alignSource, conflictSections, hasConflictMarkers, parseRanges, sourceProjection, stagingSections } from './diff.mjs'
import { paths as executables } from './paths.mjs'

const conflicts = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])
const maxText = 384 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function conflict(message) {
  return Object.assign(new Error(message), { code: 'conflict' })
}

function git(cwd, args, { index, objects, input, signal, accept = [], onData } = {}) {
  const env = { ...process.env, LC_ALL: 'C' }
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_EXTERNAL_DIFF']) delete env[key]
  if (index) env.GIT_INDEX_FILE = index
  if (objects) env.GIT_OBJECT_DIRECTORY = objects

  return new Promise((resolve, reject) => {
    const child = spawn(executables.git || 'git', [
      '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
      '-c', 'core.splitIndex=false', ...args
    ], { cwd, env, signal, timeout: 20_000, windowsHide: true })
    const stdout = []
    const stderr = []
    let size = 0
    let errors = 0
    child.stdout.on('data', (chunk) => {
      if (onData) return onData(chunk)
      size += chunk.length
      if (size > 8 * 1024 * 1024) {
        child.kill()
        reject(new Error('Вывод Git слишком большой.'))
      } else {
        stdout.push(chunk)
      }
    })
    child.stderr.on('data', (chunk) => {
      errors += chunk.length
      if (errors <= 8192) stderr.push(chunk)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0 || accept.includes(code)) resolve(Buffer.concat(stdout))
      else reject(new Error(Buffer.concat(stderr).toString().trim() || 'Команда Git не завершилась.'))
    })
    child.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE') reject(error)
    })
    child.stdin.end(input)
  })
}

function outputLine(bytes) {
  return bytes.toString().replace(/\r?\n$/, '')
}

async function gitPath(root, path, signal) {
  return outputLine(await git(root, ['rev-parse', '--path-format=absolute', '--git-path', path], { signal }))
}

async function optional(action) {
  try {
    return await action()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function temporary(parent, action) {
  const dir = await mkdtemp(join(parent, 'selective-stage-'))
  try {
    return await action(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function repoRoot(cwd, signal) {
  return outputLine(await git(cwd, ['rev-parse', '--show-toplevel'], { signal }))
}

export async function repoGitDir(root, signal) {
  // Linked worktrees have a .git file and a separate index and HEAD.
  return outputLine(await git(root, ['rev-parse', '--absolute-git-dir'], { signal }))
}

function stamp(info) {
  return info ? [info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':') : ''
}

export async function fileStamp(path) {
  return stamp(await optional(() => lstat(path)))
}

export async function gitStamp(dir) {
  const paths = ['index', 'HEAD', 'logs/HEAD']
  return (await Promise.all(paths.map(path => fileStamp(join(dir, path))))).join('|')
}

export async function repoBranch(root, signal) {
  const name = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal, accept: [1] })
  return outputLine(name.length ? name : await git(root, ['rev-parse', '--short', 'HEAD'], { signal }))
}

function records(raw) {
  const result = []
  for (let start = 0; start < raw.length;) {
    const end = raw.indexOf(0, start)
    result.push(raw.subarray(start, end))
    start = end + 1
  }
  return result
}

async function status(root, path, signal) {
  const raw = await git(root, [
    'status', '--porcelain=v1', '-z', '--no-renames',
    '--untracked-files=all', '--ignore-submodules=dirty', '--', ...(path ? [path] : [])
  ], { signal })
  return records(raw).flatMap((record) => {
    const code = record.toString('ascii', 0, 2)
    const name = record.subarray(3).toString()
    const file = {
      path: name, conflict: conflicts.has(code),
      unsupportedPath: !Buffer.from(name).equals(record.subarray(3))
    }
    if (file.conflict) return [{ ...file, area: 'conflicts', kind: '!' }]
    if (code === '??') return [{ ...file, area: 'untracked', kind: '?' }]
    const files = []
    if (code[1] !== ' ') files.push({ ...file, area: 'unstaged', kind: code[1] })
    if (code[0] !== ' ') files.push({ ...file, area: 'staged', kind: code[0] })
    return files
  })
}

// Read each side of the index in one Git invocation. With -z and no rename
// detection only the first two tabs delimit fields. The path can contain tabs.
async function trackedCounts(root, files, area, signal) {
  const targets = new Map(files.filter(f => f.area === area && !f.unsupportedPath).map(f => [f.path, f]))
  if (!targets.size) return
  const raw = await git(root, ['diff', '--numstat', '-z', '--no-renames', '--no-color', '--no-ext-diff',
    '--no-textconv', '--ignore-submodules=dirty', ...(area === 'staged' ? ['--cached'] : []), '--'], { signal })
  for (const record of records(raw)) {
    const first = record.indexOf('\t')
    const second = record.indexOf('\t', first + 1)
    if (first < 1 || second < 0) continue
    const name = record.subarray(second + 1)
    const file = targets.get(name.toString())
    if (!file || !Buffer.from(file.path).equals(name)) continue
    const added = record.toString('ascii', 0, first)
    const removed = record.toString('ascii', first + 1, second)
    if (added === '-') file.binary = true
    else file.lines = { added: Number(added), removed: Number(removed) }
  }
}

// Untracked files have no index entry. Count LF-delimited lines directly,
// without adding paths to Git or following symlinks out of the worktree.
async function untrackedCounts(root, files, signal, cache) {
  const pending = files.filter(f => f.area === 'untracked' && !f.unsupportedPath)
  const next = new Map()
  let budget = 16 * 1024 * 1024
  async function count(file) {
    const path = join(root, file.path)
    const info = await lstat(path)
    if (!info.isFile() || info.size > 8 * 1024 * 1024) return
    const key = stamp(info) + ':' + info.size
    let entry = cache.get(path)
    if (entry?.key !== key) {
      if (info.size > budget) return
      budget -= info.size
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const bytes = Buffer.alloc(info.size)
        const { bytesRead } = await handle.read(bytes)
        if (bytesRead !== info.size) return
        if (bytes.includes(0)) entry = { key, binary: true }
        else {
          let added = bytes.length && bytes.at(-1) !== 10 ? 1 : 0
          for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, i + 1)) added++
          entry = { key, lines: { added, removed: 0 } }
        }
      } finally {
        await handle.close()
      }
    }
    next.set(path, entry)
    if (entry.binary) file.binary = true
    else file.lines = entry.lines
  }
  async function run() {
    while (pending.length) {
      signal?.throwIfAborted()
      // Files may vanish or become unreadable between status and lstat.
      await count(pending.pop()).catch(() => {})
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, pending.length) }, run))
  cache.clear()
  for (const [path, entry] of next) cache.set(path, entry)
}

export async function listFiles(root, signal, cache = new Map()) {
  const files = await status(root, undefined, signal)
  const visible = []
  let size = 0
  for (const file of files) {
    size += Buffer.byteLength(JSON.stringify(file)) + 56 // reserve space for line counts
    if (visible.length === 1500 || size > 600_000) break
    visible.push(file)
  }
  // A stats failure should not hide the status tree or prevent staging.
  await Promise.allSettled([
    trackedCounts(root, visible, 'staged', signal),
    trackedCounts(root, visible, 'unstaged', signal),
    untrackedCounts(root, visible, signal, cache)
  ])
  signal?.throwIfAborted()
  return { files: visible, total: files.length }
}

function entries(raw, tree = false) {
  return records(raw).map((record) => {
    const tab = record.indexOf(9)
    const fields = record.toString('ascii', 0, tab).split(' ')
    const [mode, oid, stage] = tree ? [fields[0], fields[2], '0'] : fields
    return { mode, oid, stage, path: record.subarray(tab + 1).toString() }
  })
}

function text(bytes) {
  if (bytes.length > maxText || bytes.includes(0)) return null
  try {
    return decoder.decode(bytes)
  } catch {
    return null
  }
}

async function readBlob(root, entry, signal) {
  if (!entry) return ''
  if (!/^100(644|755)$/.test(entry.mode)) return null
  const size = Number(outputLine(await git(root, ['cat-file', '-s', entry.oid], { signal })))
  if (size > maxText) return null
  return text(await git(root, ['cat-file', 'blob', entry.oid], { signal }))
}

async function workFile(root, path, dir, signal) {
  const absolute = join(root, path)
  const info = await optional(() => lstat(absolute))
  if (!info) return { exists: false, bytes: Buffer.alloc(0), text: '' }
  if (!info.isFile() || info.size > maxText) return { exists: true, text: null, stamp: stamp(info) }
  const bytes = await readFile(absolute)
  if (bytes.length > maxText) return { exists: true, text: null }
  const objects = join(dir, 'objects')
  await mkdir(join(objects, 'info'), { recursive: true })
  const commonObjects = await gitPath(root, 'objects', signal)
  await writeFile(join(objects, 'info', 'alternates'), commonObjects + '\n')
  // Use Git's clean conversion in a scratch object store. Reviewing writes no
  // objects or intent-to-add entries to the user's repository.
  const oid = outputLine(await git(root, ['hash-object', '-w', `--path=${path}`, '--stdin'], {
    objects, input: bytes, signal
  }))
  const size = Number(outputLine(await git(root, ['cat-file', '-s', oid], { objects, signal })))
  const canonical = size <= maxText
    ? text(await git(root, ['cat-file', 'blob', oid], { objects, signal }))
    : null
  return { exists: true, bytes, text: canonical, mode: info.mode, oid, stamp: stamp(info) }
}

async function lineDiff(root, dir, before, after, signal) {
  if (before === after) return []
  const left = join(dir, 'before')
  const right = join(dir, 'after')
  await writeFile(left, before)
  await writeFile(right, after)
  const patch = await git(root, [
    'diff', '--no-index', '--text', '--no-ext-diff', '--no-textconv',
    '--no-color', '--diff-algorithm=myers', '--unified=0', '--', left, right
  ], { signal, accept: [1] })
  return parseRanges(patch.toString())
}

async function readState(root, path, dir, signal, area) {
  const file = (await status(root, path, signal)).find((candidate) =>
    candidate.path === path && !candidate.unsupportedPath &&
    (area ? candidate.area === area : candidate.area !== 'staged')
  )
  if (!file) return null
  const head = outputLine(await git(root, ['rev-parse', '--verify', '-q', 'HEAD'], { signal, accept: [1] }))
  const base = head && entries(
    await git(root, ['ls-tree', '-z', head, '--', path], { signal }), true
  ).find((entry) => entry.path === path)
  const tracked = entries(await git(root, ['ls-files', '--stage', '-z', '--', path], { signal }))
    .filter((entry) => entry.path === path)
  // Unstage compares HEAD with the index. The working copy is independent.
  const work = file.area === 'staged' ? {} : await workFile(root, path, dir, signal)
  const revision = createHash('sha256')
    .update(JSON.stringify([head, file, base, tracked, work.exists, work.mode, work.oid]))
    .update(work.bytes ?? Buffer.alloc(0)).digest('hex')
  return { file, base, tracked, work, revision }
}

const unsupported = 'Файл не является текстом UTF-8, относится к специальному типу или слишком большой для просмотра.'

async function conflictReview(root, dir, { tracked, work, file }, signal) {
  const oursEntry = tracked.find((entry) => entry.stage === '2')
  const theirsEntry = tracked.find((entry) => entry.stage === '3')
  const ours = await readBlob(root, oursEntry, signal)
  const theirs = await readBlob(root, theirsEntry, signal)
  if (ours === null || theirs === null || work.text === null) return { message: unsupported }

  const rebase = Boolean(await optional(async () => stat(await gitPath(root, 'rebase-merge', signal)))) ||
    Boolean(await optional(async () => stat(await gitPath(root, 'rebase-apply', signal))))
  const left = rebase ? theirs : ours
  const right = rebase ? ours : theirs
  const markerAttr = records(await git(root, ['check-attr', '-z', 'conflict-marker-size', '--', file.path], { signal }))
  const size = parseInt(markerAttr.at(-1)?.toString(), 10)
  const markerSize = size > 0 && size < 256 ? size : 7
  const sections = conflictSections(work.text, markerSize)
  const leftMissing = rebase ? !theirsEntry : !oursEntry
  const rightMissing = rebase ? !oursEntry : !theirsEntry
  if (leftMissing || rightMissing) {
    return {
      leftMissing, rightMissing, markerSize,
      sections: [{ block: true, left, right, result: work.text, leftLine: 1, rightLine: 1 }]
    }
  }

  if (rebase) {
    for (const section of sections) {
      if (section.block) [section.left, section.right] = [section.right, section.left]
    }
  }
  const leftView = sourceProjection(sections, 'left')
  const rightView = sourceProjection(sections, 'right')
  alignSource(sections, 'left', await lineDiff(root, dir, leftView, left, signal), left)
  alignSource(sections, 'right', await lineDiff(root, dir, rightView, right, signal), right)
  return { sections, markerSize }
}

async function stageReview(root, dir, state, signal) {
  const { base, tracked, work, file } = state
  // The editable draft always starts from the index. The opposite side is
  // the working tree for stage and HEAD for unstage, even for an unborn HEAD.
  const unstage = file.area === 'staged'
  const indexed = tracked[0]
  const stagedText = await readBlob(root, indexed, signal)
  const targetText = unstage ? await readBlob(root, base, signal) : work.text
  if (stagedText === null || targetText === null) return { message: unsupported }
  const ranges = await lineDiff(root, dir, stagedText, targetText, signal)
  const sections = stagingSections(stagedText, targetText, ranges)
  const fileMode = await git(root, ['config', '--bool', 'core.fileMode'], { signal, accept: [1] })
  const executable = outputLine(fileMode) !== 'false'
  const workMode = work.mode & 0o100 ? '100755' : '100644'
  const targetMode = unstage ? base?.mode : executable ? workMode : indexed?.mode
  const mode = indexed?.mode ?? targetMode ?? '100644'
  const targetExists = unstage ? Boolean(base) : work.exists
  const metadata = (!ranges.length && Boolean(indexed) !== targetExists) ||
    Boolean(targetExists && targetMode && mode !== targetMode)
  return {
    sections, stagedText, targetExists, mode, targetMode, metadata,
    metadataLabel: !targetExists ? 'Удалить файл из индекса' :
      (!indexed ? 'Добавить файл в индекс' : 'Применить режим файла')
  }
}

async function buildReview(root, dir, state, signal) {
  return state.file.conflict
    ? conflictReview(root, dir, state, signal)
    : stageReview(root, dir, state, signal)
}

export async function reviewFile(root, path, signal, area) {
  return temporary(tmpdir(), async (dir) => {
    const state = await readState(root, path, dir, signal, area)
    if (!state) return null
    const model = await buildReview(root, dir, state, signal)
    const response = {
      file: state.file, revision: state.revision, stamp: state.work.stamp ?? '',
      sections: model.sections ?? null,
      metadata: Boolean(model.metadata), metadataLabel: model.metadataLabel ?? null,
      leftMissing: Boolean(model.leftMissing), rightMissing: Boolean(model.rightMissing),
      message: model.message ?? null
    }
    if (Buffer.byteLength(JSON.stringify(response)) > 850_000 || model.sections?.length > 1000) {
      return { file: state.file, stamp: response.stamp, message: 'Diff слишком большой для просмотра.' }
    }
    return response
  })
}

function normalize(text) {
  return text.replace(/\r\n?/g, '\n')
}

function draftText(sections, values, allowPicks) {
  if (!Array.isArray(values) || values.length !== sections.length) throw new Error('Черновик не совпадает с текущим diff.')
  return sections.map((section, index) => {
    // A boolean references the original draft (false) or working copy (true).
    // Reuse the normal line-ending logic for picks and manual text alike.
    const pick = values[index]
    const value = allowPicks && typeof pick === 'boolean' ? normalize(pick ? section.right : section.result) : pick
    if (typeof value !== 'string') throw new Error('Черновик не совпадает с текущим diff.')
    for (const candidate of [section.result, section.right, section.left]) {
      if (candidate !== undefined && normalize(candidate) === value) return candidate
    }
    const original = section.result || section.right || section.left
    if (!value.includes('\n') || !original?.includes('\r')) return value
    const endings = original.match(/\r\n?|\n/g)
    if (endings.every(end => end === endings[0])) return value.replaceAll('\n', endings[0])
    // Keep mixed line endings in place for manual edits of the same length.
    if (endings.length !== value.split('\n').length - 1) {
      throw new Error('В блоке смешаны окончания строк. Выберите блок целиком или сохраните число строк.')
    }
    let line = 0
    return value.replaceAll('\n', () => endings[line++])
  }).join('')
}

async function updateEntry(root, path, body, mode, index, signal) {
  if (body === null) {
    const zeros = outputLine(await git(root, ['hash-object', '--stdin'], { signal })).replace(/./g, '0')
    await git(root, ['update-index', '-z', '--index-info'], {
      index, signal, input: Buffer.from(`0 ${zeros}\t${path}\0`)
    })
    return null
  }
  const oid = outputLine(await git(root, ['hash-object', '-w', '--stdin'], { input: body, signal }))
  await git(root, ['update-index', '-z', '--index-info'], {
    index, signal, input: Buffer.from(`${mode} ${oid}\t${path}\0`)
  })
  return oid
}

async function sameWorktreeFile(root, path, work) {
  const absolute = join(root, path)
  const info = await optional(() => lstat(absolute))
  if (!info) return !work.exists
  if (!work.exists || !info.isFile() || info.size !== work.bytes?.length || info.mode !== work.mode) return false
  return work.bytes.equals(await readFile(absolute))
}

async function replaceWorktreeFile(absolute, body, mode) {
  if (body === null) {
    await optional(() => unlink(absolute))
    return
  }
  await temporary(dirname(absolute), async (dir) => {
    const file = join(dir, 'result')
    await writeFile(file, body, { mode: mode & 0o777 })
    await rename(file, absolute)
  })
}

// A literal Git path can still match a whole directory. Compare every other
// index entry (raw path, mode, object and conflict stage) before publishing.
async function otherEntries(root, index, selected, signal) {
  const hash = createHash('sha256')
  let tail = Buffer.alloc(0)
  // Stream the index so large repositories don't hit the diff output limit.
  await git(root, ['ls-files', '--stage', '-z'], { index, signal, onData(chunk) {
    const data = tail.length ? Buffer.concat([tail, chunk]) : chunk
    let start = 0
    for (let end; (end = data.indexOf(0, start)) !== -1; start = end + 1) {
      const path = data.subarray(data.indexOf(9, start) + 1, end)
      const name = path.toString()
      if (!selected.has(name) || !Buffer.from(name).equals(path)) {
        hash.update(data.subarray(start, end + 1))
      }
    }
    tail = data.subarray(start)
  } })
  if (tail.length) throw conflict('Не удалось проверить содержимое индекса.')
  return hash.digest('hex')
}

// Publish the temporary index only after the whole operation succeeds.
async function withIndex(root, paths, signal, action) {
  const index = await gitPath(root, 'index', signal)
  const lockPath = index + '.lock'
  let lock
  let published = false
  try {
    try {
      lock = await open(lockPath, 'wx', 0o666)
    } catch (error) {
      if (error.code === 'EEXIST') throw conflict('Индекс занят другой командой Git. Повторите попытку.')
      throw error
    }
    await temporary(dirname(index), async (dir) => {
      const copy = join(dir, 'index')
      await optional(async () => {
        await copyFile(index, copy)
        await lock.chmod((await stat(index)).mode & 0o777)
      })

      const selected = new Set(paths)
      const prepare = async (bytes) => {
        const [before, after] = await Promise.all([
          otherEntries(root, index, selected, signal),
          otherEntries(root, copy, selected, signal)
        ])
        if (before !== after) {
          throw conflict('Git затронул бы невыбранные файлы. Индекс оставлен без изменений.')
        }
        await lock.writeFile(bytes)
        await lock.close()
        signal?.throwIfAborted()
      }
      const publish = async () => {
        await rename(lockPath, index)
        published = true
      }
      await action({ dir, copy, prepare, publish })
    })
  } finally {
    if (lock) {
      await lock.close()
      if (!published) await rm(lockPath, { force: true })
    }
  }
}

export async function changeFiles(root, area, paths, signal) {
  if (!['staged', 'unstaged', 'untracked'].includes(area) || !paths.length) {
    throw conflict('Выберите файлы без конфликтов.')
  }
  await withIndex(root, paths, signal, async ({ copy, prepare, publish }) => {
    const current = await status(root, undefined, signal)
    const allowed = new Set(current.filter(file =>
      file.area === area && !file.unsupportedPath).map(file => file.path))
    if (paths.some(path => !allowed.has(path))) throw conflict('Список изменений устарел.')
    const args = area === 'staged' ? ['reset', '-q'] : ['add', '-A']
    await git(root, [...args, '--pathspec-from-file=-', '--pathspec-file-nul'], {
      index: copy, signal, input: paths.join('\0') + '\0'
    })
    await prepare(await readFile(copy))
    await publish()
  })
}

export async function applyFile(root, input, signal) {
  const { path, revision, values, metadata, remove, resolved, area } = input
  await withIndex(root, [path], signal, async ({ dir, copy, prepare, publish }) => {
    const state = await readState(root, path, dir, signal, area)
    if (!state || state.revision !== revision) {
      throw conflict('Файл, ветка или индекс изменились. Откройте свежий diff.')
    }
    const model = await buildReview(root, dir, state, signal)
    if (!model.sections) throw new Error(model.message)
    const draft = draftText(model.sections, values, !state.file.conflict && state.file.area !== 'staged')
    if (Buffer.byteLength(draft) > maxText) throw new Error('Результат слишком большой.')
    const resolving = state.file.conflict
    let result
    let mode
    if (resolving) {
      if (model.sections.some((section, index) => section.block && resolved?.[index] !== true)) {
        throw new Error('Разберите все блоки конфликта перед сохранением.')
      }
      if (remove && (!model.leftMissing && !model.rightMissing || draft)) {
        throw new Error('Этот конфликт нельзя решить удалением выбранного результата.')
      }
      if (hasConflictMarkers(draft, model.markerSize)) {
        throw new Error('В результате остались маркеры конфликта.')
      }
      result = remove ? null : draft
      mode = state.tracked.find((entry) => entry.stage === '2')?.mode ??
        state.tracked.find((entry) => entry.stage === '3')?.mode ?? '100644'
    } else {
      if (draft === model.stagedText && !(metadata && model.metadata)) {
        throw new Error('В черновике нет изменений.')
      }
      result = !model.targetExists && !draft ? null : draft
      mode = metadata && model.metadata ? model.targetMode ?? model.mode : model.mode
    }

    const oid = await updateEntry(root, path, result, mode, copy, signal)
    await prepare(await readFile(copy))
    if (!resolving) {
      if (state.file.area !== 'staged' && !await sameWorktreeFile(root, path, state.work)) {
        throw conflict('Рабочий файл изменился во время применения черновика.')
      }
      signal?.throwIfAborted()
      return publish()
    }

    const absolute = join(root, path)
    const workingBody = oid ? await git(root, ['cat-file', '--filters', `--path=${path}`, oid], {
      index: copy, signal
    }) : null
    if (!await sameWorktreeFile(root, path, state.work)) {
      throw conflict('Рабочий файл изменился во время разрешения конфликта.')
    }
    signal?.throwIfAborted()
    await replaceWorktreeFile(absolute, workingBody, state.work.mode ?? parseInt(mode, 8))
    try {
      await publish()
    } catch (error) {
      const updated = await optional(() => readFile(absolute))
      if (workingBody?.equals(updated ?? Buffer.alloc(0)) || (workingBody === null && !updated)) {
        await replaceWorktreeFile(absolute, state.work.exists ? state.work.bytes : null, state.work.mode)
      }
      throw error
    }
  })
}
