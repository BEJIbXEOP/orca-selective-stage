const modifiers = ['Ctrl', 'Cmd', 'Alt', 'Shift']
const special = ['Up', 'Down', 'Left', 'Right', 'Space', 'Tab', 'Enter', 'Escape', 'Home', 'End', 'Backspace', 'Delete']

// One chord only. Never accept CLI options, sequences or an unmodified text key.
export function shortcut(value) {
  if (typeof value !== 'string' || value.length > 48) return null
  const parts = value.split('+').map(part => part.trim())
  const key = parts.pop()
  const fn = /^F(?:[1-9]|1\d|2[0-4])$/i.test(key)
  const named = special.find(name => name.toLowerCase() === key.toLowerCase())
  if (!fn && (!parts.length || (!named && !/^[a-z0-9,./;='\[\]\\-]$/i.test(key)))) return null
  const names = [...modifiers, 'CmdOrCtrl', 'Meta']
  const mods = parts.map(part => names.find(name => name.toLowerCase() === part.toLowerCase()))
  if (mods.includes(undefined) || new Set(mods).size !== mods.length) return null
  return [...mods, named ?? key.toUpperCase()].join('+')
}

// Navigation runs inside the editor. Leave typing and the built-in editing
// shortcuts alone, including when settings came directly from Orca.
export function navigationShortcut(value, mac = false) {
  const parsed = shortcut(value)
  if (!parsed) return null
  const parts = parsed.replace('CmdOrCtrl', mac ? 'Cmd' : 'Ctrl').replace('Meta', 'Cmd').split('+')
  const key = parts.pop()
  if (new Set(parts).size !== parts.length) return null
  if (parts.every(part => part === 'Shift') && !/^F\d+$/.test(key)) return null
  if ((parts.includes('Ctrl') || parts.includes('Cmd')) && ['Enter', 'F', 'Z', 'Y'].includes(key)) return null
  return [...modifiers.filter(mod => parts.includes(mod)), key].join('+')
}

const punctuation = { Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", BracketLeft: '[',
  BracketRight: ']', Backslash: '\\', Minus: '-', Equal: '=' }

function heldModifiers(event) {
  const mods = [event.ctrlKey, event.metaKey, event.altKey, event.shiftKey]
  return modifiers.filter((_, i) => mods[i])
}

export function matchesSourceClick(event, binding) {
  const keys = heldModifiers(event)
  return event.button === 2 && keys.length > 0 && keys.join('+') === binding
}

export function eventShortcut(event) {
  if (event.isComposing || event.getModifierState?.('AltGraph')) return null
  // Use physical letter keys so a shortcut still works with a Cyrillic layout.
  const code = event.code || event.key
  const key = punctuation[code] ?? code.replace(/^(Key|Digit|Arrow)/, '')
  return [...heldModifiers(event), key].join('+')
}
