export function typography(editor = {}, settings = {}) {
  const base = Number.isFinite(editor.fontSize) ? Math.min(32, Math.max(8, editor.fontSize)) : 13
  const size = Number.isInteger(settings.fontSize) && settings.fontSize >= 8 && settings.fontSize <= 32
    ? settings.fontSize : base
  const fallback = editor.cssFontFamily?.trim() || '"JetBrains Mono", var(--orca-font-mono, monospace)'
  const name = typeof settings.fontFamily === 'string' ? settings.fontFamily.trim() : ''
  const family = name ? JSON.stringify(name) + ', ' + fallback : fallback
  const weight = Number(settings.fontWeight || editor.fontWeight)
  const spacing = editor.lineHeight > 0 ? editor.lineHeight / base : 1.6
  const height = Math.max(16, Math.round(size * Math.min(3, Math.max(1, spacing))))
  return {
    family, size, height, weight: weight >= 100 && weight <= 900 ? weight : 400,
    treeFont: settings.treeFont === true
  }
}

export function followTypography(orca, apply) {
  let editor
  let settings
  let version = 0
  const update = () => apply(typography(editor, settings), settings)
  async function readSettings() {
    const request = ++version
    try {
      const values = await orca.settings.get()
      if (request !== version) return
      settings = values
      update()
    } catch (error) {
      console.warn('Не удалось прочитать настройки Selective Stage', error)
    }
  }
  update()
  if (orca.settings) {
    orca.settings.onDidChange(readSettings)
    readSettings()
  }
  orca.on('editor.typography.changed', value => {
    editor = value
    update()
  })
  if (orca.host?.has('editor.readTypography')) {
    orca.host.call('editor.readTypography').then(value => {
      // The subscription can deliver a newer value while the initial read is in flight.
      if (!editor) {
        editor = value
        update()
      }
    }).catch(error => console.warn('Не удалось прочитать шрифт Orca', error))
  }
}
