import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { followTypography, typography } from './ui/typography.mjs'
import { navigationKeys, sourceClickBinding } from './ui/preferences.mjs'
import { eventShortcut, matchesSourceClick, navigationShortcut } from './shortcut.mjs'

const editor = { cssFontFamily: '"Example Mono", monospace', fontSize: 16, fontWeight: '550', lineHeight: 24 }
const manifest = JSON.parse(readFileSync(new URL('./orca-plugin.json', import.meta.url), 'utf8'))
const defaults = Object.fromEntries(manifest.contributes.settings.map(item => [item.key, item.default]))

test('right click shows the menu unless the quick-open modifiers match exactly', () => {
  const click = { button: 2 }
  const quick = { ...click, ctrlKey: true }
  assert.equal(defaults.treeEditor, 'source')
  assert.ok(!matchesSourceClick(click, sourceClickBinding().key))
  assert.ok(matchesSourceClick(quick, sourceClickBinding().key))
  assert.ok(!matchesSourceClick({ ...quick, shiftKey: true }, sourceClickBinding().key))
  assert.ok(!matchesSourceClick({ ...quick, button: 0 }, sourceClickBinding().key))
  assert.deepEqual(sourceClickBinding({ sourceRightClick: 'none' }), sourceClickBinding())
  for (const sourceRightClick of ['off', 'invalid']) {
    assert.ok(!matchesSourceClick(quick, sourceClickBinding({ sourceRightClick }).key))
  }
  for (let mask = 1; mask < 16; mask++) {
    const event = { ...click, ctrlKey: mask & 1, metaKey: mask & 2, altKey: mask & 4, shiftKey: mask & 8 }
    const options = manifest.contributes.settings.find(s => s.key === 'sourceRightClick').enum
    const matches = options.filter(key => matchesSourceClick(event, key))
    assert.equal(matches.length, 1)
    assert.ok(sourceClickBinding({ sourceRightClick: matches[0] }).label.includes('ПКМ'))
  }
})

test('block shortcuts have independent defaults and reject duplicate or unsafe bindings', () => {
  const original = { next: 'F7', prev: 'Shift+F7' }
  assert.deepEqual(navigationKeys(), original)
  assert.deepEqual(navigationKeys({ nextBlockShortcut: 'alt + down' }), { ...original, next: 'Alt+Down' })
  assert.deepEqual(navigationKeys({ nextBlockShortcut: 'shift+f7' }), original)
  assert.deepEqual(navigationKeys({ nextBlockShortcut: 'ctrl+shift+j', prevBlockShortcut: 'Shift+Ctrl+J' }), original)
  assert.equal(navigationShortcut('CmdOrCtrl+J', true), 'Cmd+J')
  for (const key of ['Ctrl+Enter', 'Cmd+Shift+Z', 'Ctrl+F', 'Shift+J', 'j', 'Ctrl+Ctrl+K']) {
    assert.equal(navigationShortcut(key), null)
  }
})

test('navigation uses physical letter keys and matches all modifiers exactly', () => {
  assert.equal(eventShortcut({ key: 'л', code: 'KeyK', ctrlKey: true }), 'Ctrl+K')
  assert.equal(eventShortcut({ key: 'F7', shiftKey: true }), 'Shift+F7')
  assert.equal(eventShortcut({ code: 'F7', altKey: true }), 'Alt+F7')
  assert.equal(eventShortcut({ code: 'ArrowUp', altKey: true }), 'Alt+Up')
  assert.equal(eventShortcut({ code: 'F7', isComposing: true }), null)
})

test('default settings follow Orca, including variable font weights and zoom', () => {
  assert.deepEqual(typography(editor, defaults), {
    family: editor.cssFontFamily, size: 16, weight: 550, height: 24, treeFont: false
  })
  assert.equal(typography({ ...editor, fontSize: 26, lineHeight: 0 }, defaults).height, 42)
  assert.equal(typography().height, 21)
})

test('each override works independently and preserves the Orca fallback stack', () => {
  assert.deepEqual(typography(editor, { ...defaults, fontSize: 20 }), {
    family: editor.cssFontFamily, size: 20, height: 30, weight: 550, treeFont: false
  })
  const custom = { fontFamily: ' JetBrains Mono ', fontWeight: 700, treeFont: true }
  assert.deepEqual(typography(editor, custom), {
    family: '"JetBrains Mono", ' + editor.cssFontFamily, size: 16, height: 24, weight: 700, treeFont: true
  })
  assert.equal(typography(editor, { fontFamily: '   ', fontSize: 999 }).size, 16)
  assert.equal(typography(editor, { fontSize: 8 }).height, 16)
})

test('live settings and editor events beat late initial reads and allow a reset', async () => {
  const initialEditor = Promise.withResolvers()
  const initialSettings = Promise.withResolvers()
  let changeEditor, changeSettings, font
  const orca = {
    host: { has: () => true, call: () => initialEditor.promise },
    settings: { get: () => initialSettings.promise, onDidChange: fn => { changeSettings = fn } },
    on(name, fn) {
      assert.equal(name, 'editor.typography.changed')
      changeEditor = fn
    }
  }
  followTypography(orca, value => { font = value })
  changeEditor(editor)
  orca.settings.get = async () => ({ fontSize: 18 })
  await changeSettings()
  initialEditor.resolve({ fontSize: 13 })
  initialSettings.resolve(defaults)
  await Promise.resolve()
  assert.equal(font.size, 18)
  assert.equal(font.height, 27)
  changeEditor({ ...editor, fontWeight: 'normal' })
  assert.equal(font.weight, 400)
  assert.equal(font.size, 18)
  orca.settings.get = async () => defaults
  await changeSettings()
  assert.equal(font.size, 16)
})
