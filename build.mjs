import { readFile } from 'node:fs/promises'
import { bundleEditor } from './src/bundle.mjs'

await bundleEditor(JSON.parse(await readFile('src/editor.json', 'utf8')))
