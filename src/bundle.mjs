import { build } from 'esbuild'

export function bundleEditor({ entry, output, theme, grammars }, options = {}) {
  return build({
    entryPoints: [entry],
    outfile: output,
    bundle: true, minify: true, target: 'chrome126', legalComments: 'eof',
    define: {
      DARCULA_THEME: JSON.stringify(theme),
      TEXTMATE_LANGUAGES: JSON.stringify(grammars)
    },
    ...options
  })
}
