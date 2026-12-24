import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { cli } from './terminal.mjs'

const run = promisify(execFile)
const maxText = 384 * 1024

function inside(root, file) {
  const path = relative(root, file)
  return path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

// HEAD, index, draft and conflict panes may all have different line numbers.
// Prefer the clicked text with matching neighbours, then the nearest line.
export function locateLine(text, { line, column, context }) {
  const lines = text.split(/\r\n?|\n/)
  const hint = Math.min(line, lines.length) - 1
  let best = hint
  if (Array.isArray(context) && context.length === 5 && typeof context[2] === 'string') {
    let score = 0
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].slice(0, 160) !== context[2]) continue
      let value = 1
      for (const delta of [-2, -1, 1, 2]) {
        const sample = context[delta + 2]
        if (sample && lines[i + delta]?.slice(0, 160) === sample) value += Math.abs(delta) === 1 ? 2 : 1
      }
      if (value > score || (value === score && Math.abs(i - hint) < Math.abs(best - hint))) {
        score = value
        best = i
      }
    }
  }
  return { line: best + 1, column: Math.min(column, lines[best].length + 1) }
}

export async function sourceTarget({ root, directory, workspaceId }, path, position) {
  const base = await realpath(root)
  const file = join(base, path)
  if (!inside(base, file)) throw Error('Файл за пределами репозитория.')
  const info = await lstat(file).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw Error('Файла нет в рабочей копии.')
    throw error
  })
  if (!info.isFile() || await realpath(file) !== file) throw Error('Открыть можно только обычный файл репозитория.')
  const selector = /^(identity|folder):/.test(workspaceId) ? workspaceId : 'id:' + workspaceId
  const worktree = inside(await realpath(directory), file) ? selector : 'path:' + base
  const target = { file, worktree }
  if (!position) return target
  if (![position.line, position.column].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('Некорректная позиция.')
  if (info.size > maxText) return target
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const bytes = Buffer.alloc(info.size)
    const { bytesRead } = await handle.read(bytes)
    if (bytesRead !== info.size || bytes.includes(0)) return target
    return { ...target, ...locateLine(bytes.toString('utf8'), position) }
  } finally {
    await handle.close()
  }
}

async function local(args, signal) {
  const { stdout } = await run(cli, [...args, '--environment', 'local', '--json'],
    { signal, timeout: 8000, windowsHide: true })
  const reply = JSON.parse(stdout)
  if (!reply.ok) throw Error('Orca отклонила запрос.')
  return reply.result
}

export async function openSource({ file, worktree, line, column, editor }, signal, invoke = local) {
  if (editor === 'solid') {
    try {
      const { plugins } = await invoke(['plugin', 'list'], signal)
      const solid = ['local.darcula-solid-syntax', 'bejibxeop.darcula-solid-syntax']
        .map(key => plugins.find(plugin => plugin.pluginKey === key))
        .find(plugin => ['running', 'idle'].includes(plugin?.status) &&
          plugin.customEditors?.some(e => e.id === 'solid' && e.extensions.some(ext => file.toLowerCase().endsWith(ext))))
      if (solid) {
        await invoke(['plugin', 'open', solid.pluginKey, '--editor', file], signal)
        return
      }
    } catch {
      // The editor can become unavailable between listing plugins and opening the file.
      signal?.throwIfAborted()
    }
  }
  const args = ['file', 'open', '--path', file, '--worktree', worktree, '--focus']
  if (line) args.push('--line', String(line), '--column', String(column))
  await invoke(args, signal)
  if (editor === 'solid') return 'Solid Syntax недоступен для этого файла. Файл открыт в Orca.'
}
