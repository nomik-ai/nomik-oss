// Maps a filename to a CodeMirror language extension, loaded lazily so each grammar stays out of the
// base bundle and only the languages a user actually opens get fetched. Returns null for plain text.
import type { Extension } from '@codemirror/state'
import type { StreamParser } from '@codemirror/language'

type Loader = () => Promise<Extension>

const js = (opts?: { typescript?: boolean; jsx?: boolean }): Loader => () =>
  import('@codemirror/lang-javascript').then((m) => m.javascript(opts))

// Wrap a CodeMirror legacy stream-parser mode. `load` MUST use a static string literal so Rollup/Vite
// can split it into its own chunk (a runtime-built specifier wouldn't bundle for production).
const stream = (load: () => Promise<Record<string, unknown>>, key: string): Loader => () =>
  Promise.all([import('@codemirror/language'), load()]).then(([lang, mod]) =>
    lang.StreamLanguage.define(mod[key] as StreamParser<unknown>),
  )

// Extension (lowercase, no dot) → loader.
const BY_EXT: Record<string, Loader> = {
  js: js(),
  cjs: js(),
  mjs: js(),
  jsx: js({ jsx: true }),
  ts: js({ typescript: true }),
  mts: js({ typescript: true }),
  cts: js({ typescript: true }),
  tsx: js({ typescript: true, jsx: true }),
  json: () => import('@codemirror/lang-json').then((m) => m.json()),
  jsonc: () => import('@codemirror/lang-json').then((m) => m.json()),
  md: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  markdown: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  mdx: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  py: () => import('@codemirror/lang-python').then((m) => m.python()),
  yaml: () => import('@codemirror/lang-yaml').then((m) => m.yaml()),
  yml: () => import('@codemirror/lang-yaml').then((m) => m.yaml()),
  css: () => import('@codemirror/lang-css').then((m) => m.css()),
  html: () => import('@codemirror/lang-html').then((m) => m.html()),
  htm: () => import('@codemirror/lang-html').then((m) => m.html()),
  // Long tail via legacy stream parsers (one package covers many grammars).
  sh: stream(() => import('@codemirror/legacy-modes/mode/shell'), 'shell'),
  bash: stream(() => import('@codemirror/legacy-modes/mode/shell'), 'shell'),
  zsh: stream(() => import('@codemirror/legacy-modes/mode/shell'), 'shell'),
  toml: stream(() => import('@codemirror/legacy-modes/mode/toml'), 'toml'),
  ini: stream(() => import('@codemirror/legacy-modes/mode/properties'), 'properties'),
  env: stream(() => import('@codemirror/legacy-modes/mode/properties'), 'properties'),
  dockerfile: stream(() => import('@codemirror/legacy-modes/mode/dockerfile'), 'dockerFile'),
  sql: stream(() => import('@codemirror/legacy-modes/mode/sql'), 'standardSQL'),
  xml: stream(() => import('@codemirror/legacy-modes/mode/xml'), 'xml'),
  svg: stream(() => import('@codemirror/legacy-modes/mode/xml'), 'xml'),
}

// Filenames that carry a language but no extension.
const BY_NAME: Record<string, Loader> = {
  dockerfile: stream(() => import('@codemirror/legacy-modes/mode/dockerfile'), 'dockerFile'),
  '.gitignore': stream(() => import('@codemirror/legacy-modes/mode/shell'), 'shell'),
  '.env': stream(() => import('@codemirror/legacy-modes/mode/properties'), 'properties'),
}

function languageLoader(filename: string): Loader | null {
  const name = filename.toLowerCase()
  if (BY_NAME[name]) return BY_NAME[name]
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : ''
  return BY_EXT[ext] ?? null
}

export async function loadLanguage(filename: string): Promise<Extension | null> {
  const loader = languageLoader(filename)
  if (!loader) return null
  try {
    return await loader()
  } catch {
    return null
  }
}
