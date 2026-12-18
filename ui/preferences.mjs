import manifest from '../orca-plugin.json' with { type: 'json' }
import { eventShortcut, navigationShortcut, shortcut } from '../shortcut.mjs'

const defaults = Object.fromEntries(manifest.contributes.settings.map(spec => [spec.key, spec.default]))
const mac = globalThis.navigator?.platform?.startsWith('Mac')

const rightClick = manifest.contributes.settings.find(spec => spec.key === 'sourceRightClick')

export function sourceClickBinding(settings = {}) {
  const key = settings.sourceRightClick === 'none' ? rightClick.default : settings.sourceRightClick ?? rightClick.default
  const label = rightClick.enumLabels[rightClick.enum.indexOf(key)]
  return label && key !== 'off' ? { key, label } : { key: 'off', label: '' }
}

export function navigationKeys(values = {}) {
  const next = navigationShortcut(values.nextBlockShortcut, mac) ?? defaults.nextBlockShortcut
  const prev = navigationShortcut(values.prevBlockShortcut, mac) ?? defaults.prevBlockShortcut
  return next === prev ? { next: defaults.nextBlockShortcut, prev: defaults.prevBlockShortcut } : { next, prev }
}

// Use the same keys, permitted values and defaults as Orca's plugin detail page.
export function preferences(settings, ui) {
  ui.pluginVersion.textContent = 'v' + manifest.version
  const controls = new Map()
  let saved = defaults
  function status(text, error = false) {
    ui.saveStatus.textContent = text
    ui.saveStatus.classList.toggle('error', error)
  }
  function assign(field, value) {
    if (field.type === 'checkbox') field.checked = value
    else field.value = value
  }
  let revision = 0
  async function load() {
    const id = ++revision
    try {
      const values = await settings.get()
      if (id !== revision) return
      saved = { ...defaults, ...values }
      saved.sourceRightClick = sourceClickBinding(saved).key
      for (const [spec, field] of controls) {
        if (field !== document.activeElement || field.type !== 'text') {
          assign(field, saved[spec.key])
        }
      }
      ui.fields.inert = false
    } catch (error) {
      status(error.message, true)
    }
  }
  for (const spec of manifest.contributes.settings) {
    const label = document.createElement('label')
    label.textContent = spec.title
    label.title = spec.description ?? ''
    const field = document.createElement(spec.enum ? 'select' : 'input')
    field.name = spec.key
    if (spec.enum) {
      spec.enum.forEach((value, i) => field.add(new Option(spec.enumLabels[i], value)))
    } else if (spec.type === 'boolean') {
      field.type = 'checkbox'
    } else {
      field.type = 'text'
      field.placeholder = spec.placeholder
      field.maxLength = spec.maxLength
    }
    const navigation = spec.key === 'nextBlockShortcut' || spec.key === 'prevBlockShortcut'
    if (navigation || spec.key === 'minimizeShortcut') {
      field.addEventListener('keydown', event => {
        if (navigation && (/^F\d+$/.test(event.key) || event.altKey && event.key.startsWith('Arrow'))) {
          event.preventDefault()
          field.value = eventShortcut(event)
          field.dispatchEvent(new Event('change'))
        } else if (event.key === 'Enter') field.blur()
      })
    }
    if (field.type === 'checkbox') label.prepend(field)
    else label.append(field)
    if (spec.key === 'minimizeShortcut') {
      const hint = document.createElement('small')
      hint.textContent = 'Укажите сочетание из Orca. Плагин отправляет его, не меняя привязку клавиш.'
      label.append(hint)
    }
    controls.set(spec, field)
    ui.fields.append(label)
    field.onchange = async () => {
      ++revision
      let value = spec.enum ? spec.enum[field.selectedIndex] :
        field.type === 'checkbox' ? field.checked : field.value.trim()
      if (navigation) {
        value = navigationShortcut(value || spec.default, mac)
        const other = spec.key === 'nextBlockShortcut' ? 'prevBlockShortcut' : 'nextBlockShortcut'
        if (!value || value === (navigationShortcut(saved[other], mac) ?? defaults[other])) {
          status(value ? 'Для переходов нужны разные сочетания.' : 'Укажите свободное сочетание, например F8 или Alt+Down.', true)
          field.value = saved[spec.key]
          return
        }
        field.value = value
      } else if (spec.key === 'minimizeShortcut') {
        value = shortcut(value || spec.default)
        if (!value) {
          status('Нужно одно сочетание, например Ctrl+Alt+A. Изменение не сохранено.', true)
          return
        }
        field.value = value
      }
      field.disabled = true
      status('Сохранение…')
      try {
        await settings.set(spec.key, value)
        saved[spec.key] = value
        status('Сохранено в Orca')
      } catch (error) {
        await load()
        status(error.message, true)
      } finally {
        field.disabled = false
      }
    }
  }
  settings.onDidChange(() => { if (ui.preferences.open) load() })
  ui.dismiss.onclick = () => ui.preferences.close()
  ui.options.disabled = false
  ui.options.onclick = () => {
    ui.fields.inert = true
    status('Изменения сохраняются автоматически')
    ui.preferences.showModal()
    load()
  }
}
