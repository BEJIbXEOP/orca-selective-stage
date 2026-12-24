import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile, readlink, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { paths as executables } from './paths.mjs'

const run = promisify(execFile)
const bundled = join(dirname(process.execPath), 'resources', 'bin', 'orca-ide')
export const cli = executables.cli || (existsSync(bundled) ? bundled : 'orca-ide')
const shells = new Map()

// The plugin API gives us terminal handles, but only the CLI exposes the
// selected split. Don't infer focus from output timestamps or agent titles.
export function activeHandle(result, directory) {
  const layouts = result.visualLayouts.filter(l => l.worktreePath === directory)
  const handles = new Set()
  function visit(group) {
    if (!group) return
    if (group.type !== 'group') {
      visit(group.first)
      visit(group.second)
      return
    }
    const tab = group.tabs.find(t => t.tabId === group.activeTabId)
    if (!tab) return
    const terminal = result.terminals.find(t => t.worktreePath === directory &&
      t.tabId === tab.tabId && t.leafId === tab.activeLeafId &&
      t.connected && t.executionHostId === 'local')
    if (terminal) handles.add(terminal.handle)
  }
  for (const layout of layouts) visit(layout.root)
  return handles.size === 1 ? [...handles][0] : null
}

async function selectedHandle(directory, signal) {
  const args = ['terminal', 'list', '--worktree', 'path:' + directory,
    '--include-visual-layouts', '--json', '--environment', 'local']
  const { stdout } = await run(cli, args, { signal, timeout: 4000, maxBuffer: 4 * 1024 * 1024 })
  return activeHandle(JSON.parse(stdout).result, directory)
}

// After an Orca upgrade, existing panes can stay on an older PTY host
// while new panes are created by a newer one in the same profile.
export async function terminalHostPids(daemon, proc = '/proc') {
  const pids = new Set()
  for (const entry of await readdir(daemon, { withFileTypes: true })) {
    if (!entry.isFile() || !/^pty-host-v\d+\.pid$/.test(entry.name)) continue
    try {
      const { pid } = JSON.parse(await readFile(join(daemon, entry.name), 'utf8'))
      if (!Number.isSafeInteger(pid) || pid <= 0) continue
      const dir = join(proc, String(pid))
      if ((await stat(dir)).uid !== process.getuid()) continue
      const exe = await readlink(join(dir, 'exe'))
      if (basename(exe).replace(/ \(deleted\)$/, '') === 'orca-terminal-host') pids.add(pid)
    } catch {
      // Stale or partially written records must not hide another live host.
    }
  }
  return [...pids]
}

// Only inspect direct children of the current user's Orca PTY hosts. Match the
// exact terminal handle, never export the environment or read shell history.
async function findShells(handles, signal) {
  const home = executables.userData || process.env.ORCA_USER_DATA_PATH ||
    join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'orca')
  const pids = await terminalHostPids(join(home, 'daemon'))
  if (!pids.length) return
  const { stdout } = await run('ps', ['--ppid', pids.join(','), '-o', 'pid='], { signal, timeout: 1500 })
  const children = new Set(stdout.match(/\d+/g) ?? [])
  for (const [handle, shell] of shells) if (!children.has(shell.pid)) shells.delete(handle)
  const prefix = 'ORCA_TERMINAL_HANDLE='
  for (const child of children) {
    const dir = '/proc/' + child
    const info = await stat(dir).catch(() => null)
    if (!info || info.uid !== process.getuid()) continue
    const env = await readFile(dir + '/environ').catch(() => null)
    if (!env) continue
    const offset = env.indexOf(prefix)
    if (offset >= 0 && (offset === 0 || env[offset - 1] === 0)) {
      const end = env.indexOf(0, offset)
      const handle = env.toString('utf8', offset + prefix.length, end)
      if (handles.has(handle)) shells.set(handle, { pid: child, inode: info.ino })
    }
    env.fill(0)
    if ([...handles].every(h => shells.has(h))) break
  }
}

async function shellCwd(handle) {
  const shell = shells.get(handle)
  if (!shell) return null
  const dir = '/proc/' + shell.pid
  const info = await stat(dir).catch(() => null)
  if (info?.ino === shell.inode) {
    const cwd = await readlink(dir + '/cwd').catch(() => null)
    if (cwd && isAbsolute(cwd) && !cwd.endsWith(' (deleted)')) return cwd
  }
  shells.delete(handle)
  return null
}

export async function terminalDirectory(directory, terminals, signal) {
  if (!terminals?.length || process.platform !== 'linux') return null
  const handles = terminals.map(t => t.id)
  if (!handles.every(h => shells.has(h))) await findShells(new Set(handles), signal).catch(() => {})
  const dirs = await Promise.all(handles.map(shellCwd))
  if (dirs[0] && dirs.every(d => d === dirs[0])) return dirs[0]
  if (handles.length === 1) return null
  const handle = await selectedHandle(directory, signal).catch(() => null)
  const cwd = dirs[handles.indexOf(handle)]
  if (!cwd) throw new Error('Не удалось определить каталог активного терминала. Выберите секцию и обновите список.')
  return cwd
}
