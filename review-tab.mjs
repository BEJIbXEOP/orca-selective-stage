import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// editor.open needs a real workspace-relative document. Keep the selection and
// all Git content in memory. The opaque ID distinguishes this editor from tabs
// created manually and from background editors belonging to other worktrees.
export async function reviewTab(directory, floating = false) {
  let folder = '.git'
  const gitDir = await lstat(join(directory, folder)).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!gitDir?.isDirectory()) {
    // Linked worktrees have a .git file. A folder workspace can also be nested.
    folder = '.orca-selective-stage'
    const dir = join(directory, folder)
    try {
      await mkdir(dir)
      await writeFile(join(dir, '.gitignore'), '*\n', { flag: 'wx' })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const ignore = join(dir, '.gitignore')
      const stat = (await lstat(dir)).isDirectory() && await lstat(ignore)
      if (!stat || !stat.isFile() || stat.size !== 2 || await readFile(ignore, 'utf8') !== '*\n') {
        throw new Error('Служебная папка Selective Stage уже занята.')
      }
    }
  }
  const path = folder + (floating ? '/Floating.selective-stage' : '/Review.selective-stage')
  const file = join(directory, path)
  let token = 'selective-stage:' + randomUUID()
  try {
    await writeFile(file, token, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const stat = await lstat(file)
    const saved = stat.isFile() && stat.size === token.length && await readFile(file, 'utf8')
    if (!saved || !/^selective-stage:[a-f0-9-]{36}$/.test(saved)) {
      throw new Error('Служебный файл Selective Stage уже занят.')
    }
    token = saved
  }
  return { path, token }
}
