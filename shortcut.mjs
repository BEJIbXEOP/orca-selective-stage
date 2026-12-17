// One chord only. Never accept CLI options, sequences or an unmodified text key.
export function shortcut(value) {
  if (typeof value !== 'string' || value.length > 48) return null
  const parts = value.split('+').map(part => part.trim())
  const key = parts.pop()
  const fn = /^F(?:[1-9]|1\d|2[0-4])$/i.test(key)
  if (!fn && (!parts.length || !/^(?:[a-z0-9,./;='\[\]\\-]|Space|Tab|Enter|Escape|Up|Down|Left|Right|Home|End|Backspace|Delete)$/i.test(key))) return null
  const names = ['Ctrl', 'Cmd', 'CmdOrCtrl', 'Alt', 'Shift', 'Meta']
  const mods = parts.map(part => names.find(name => name.toLowerCase() === part.toLowerCase()))
  if (mods.includes(undefined) || new Set(mods).size !== mods.length) return null
  return [...mods, key.length === 1 || fn ? key.toUpperCase() : key].join('+')
}
