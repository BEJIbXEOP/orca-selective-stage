import manifest from '../orca-plugin.json' with { type: 'json' }
import { shortcut } from '../shortcut.mjs'

// Use the same keys, permitted values and defaults as Orca's plugin detail page.
export function preferences(settings, ui) {
  ui.pluginVersion.textContent = 'v' + manifest.version
  const controls = new Map()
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
      for (const [spec, field] of controls) {
        if (field !== document.activeElement || field.type !== 'text') {
          assign(field, values[spec.key] ?? spec.default)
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
    if (spec.key === 'minimizeShortcut') {
      field.addEventListener('keydown', event => {
        if (event.key === 'Enter') field.blur()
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
      if (spec.key === 'minimizeShortcut') {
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
