import { EditorState, StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view'
import { defaultKeymap, indentWithTab } from '@codemirror/commands'
import { search, searchKeymap } from '@codemirror/search'
import { createHighlighterCoreSync } from '@shikijs/core'
import { createJavaScriptRegexEngine } from '@shikijs/engine-javascript'

const extensions = {
  vue: 'vue', php: 'php', js: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', css: 'css', html: 'web-html', htm: 'web-html',
  json: 'json-embedded', xml: 'xml-embedded', sql: 'sql-embedded'
}
let highlighter

// Decorations live in the view, never in the document that goes to Git.
export function decorationLayer() {
  const update = StateEffect.define()
  const field = StateField.define({
    create: () => Decoration.none,
    update(value, transaction) {
      for (const effect of transaction.effects) if (effect.is(update)) return effect.value
      return value.map(transaction.changes)
    },
    provide: field => EditorView.decorations.from(field)
  })
  return {
    field,
    set(view, ranges) {
      view.dispatch({ effects: update.of(Decoration.set(ranges, true)) })
    }
  }
}

const syntax = decorationLayer()
const theme = EditorView.theme({
  '&': {
    height: '100%', fontSize: '13px', color: 'var(--orca-foreground, #cfd2d5)',
    backgroundColor: 'var(--code-bg, ' + DARCULA_THEME.colors['editor.background'] + ')'
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: '"JetBrains Mono", var(--orca-font-mono, monospace)',
    lineHeight: '21px', fontVariantLigatures: 'none', overflow: 'auto',
    scrollbarWidth: 'thin', overscrollBehavior: 'contain'
  },
  '.syntax': { color: 'var(--code-ink, var(--ink))' },
  '.cm-line': { padding: '0 8px' },
  '.cm-content': { padding: '0', caretColor: 'currentColor' },
  '.cm-gutters': {
    backgroundColor: 'var(--orca-background, #252526)', color: 'var(--orca-muted-foreground, #898989)',
    borderRight: '1px solid var(--orca-border, #393939)'
  },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '3em', padding: '0 8px 0 5px', fontSize: '11px' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: '#859cc118' },
  '.cm-content ::selection, .cm-content::selection': { backgroundColor: '#4988e873' },
  '.cm-panels, .cm-panel.cm-search': { background: 'var(--orca-card, #303033)', color: 'inherit' },
  '.cm-textfield': { color: 'inherit', background: 'transparent' },
  '.cm-searchMatch': { backgroundColor: '#edb94655' }
})

function highlight(view, language) {
  const doc = view.state.doc
  if (!language || doc.length > 300000 || doc.lines > 9000) {
    syntax.set(view, [])
    return
  }
  highlighter ??= createHighlighterCoreSync({
    themes: [DARCULA_THEME], langs: TEXTMATE_LANGUAGES,
    engine: createJavaScriptRegexEngine({ forgiving: true })
  })
  const { tokens } = highlighter.codeToTokens(doc.toString(), {
    lang: language, theme: DARCULA_THEME.name, tokenizeMaxLineLength: 4000
  })
  const ranges = []
  for (const line of tokens) {
    for (const token of line) {
      if (!token.content || !token.color || token.color.toLowerCase() === DARCULA_THEME.colors['editor.foreground'].toLowerCase()) continue
      const style = '--ink:' + token.color
      ranges.push(Decoration.mark({ class: 'syntax', attributes: { style } })
        .range(token.offset, token.offset + token.content.length))
    }
  }
  syntax.set(view, ranges)
}

export function codeEditor(parent, { text, file, label, readOnly = true, extra = [], onChange, ownSearch = false }) {
  const language = extensions[file.split('.').pop().toLowerCase()]
  let timer
  function schedule(view) {
    clearTimeout(timer)
    timer = setTimeout(() => {
      try {
        highlight(view, language)
      } catch (error) {
        console.warn('Подсветка недоступна', error)
      }
    }, 140)
  }
  const view = new EditorView({
    parent, doc: text,
    extensions: [
      theme, syntax.field, lineNumbers(), highlightActiveLine(), highlightActiveLineGutter(),
      EditorState.tabSize.of(4), EditorState.readOnly.of(readOnly),
      EditorView.editable.of(!readOnly),
      EditorView.contentAttributes.of({ 'aria-label': label, tabindex: '0', spellcheck: 'false' }),
      ownSearch ? [] : [search({ top: true }), keymap.of(searchKeymap)],
      keymap.of(readOnly ? defaultKeymap : [...defaultKeymap, indentWithTab]),
      ...extra,
      EditorView.updateListener.of(update => {
        if (update.docChanged) {
          schedule(update.view)
          onChange?.(update)
        }
      })
    ]
  })
  if (language) schedule(view)
  return { view, destroy() { clearTimeout(timer); view.destroy() } }
}
