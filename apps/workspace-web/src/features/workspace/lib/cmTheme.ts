// CodeMirror theme — fully T5 "Full Tape Brand". Editor surface uses
// code/surface/ink tokens; syntax palette is calibrated against the brand
// (cyan keywords, teal strings + markdown headings — the signature touch in
// code, used sparingly; amber numbers; info for functions/types/props).
// All color references go through Tier-2 tokens (--brand, --signature, --info,
// etc.), so a theme repoint in tokens.css propagates here automatically —
// nothing to update if the brand hue moves. Per docs/design/t5-package/DESIGN_SYSTEM.md.
import { EditorView } from '@codemirror/view'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags as t } from '@lezer/highlight'
import type { Extension } from '@codemirror/state'

const editorTheme = EditorView.theme(
  {
    '&': {
      color: 'var(--ink-1)',
      backgroundColor: 'var(--code)',
      fontSize: '0.8125rem',
      height: '100%',
    },
    '.cm-content': {
      fontFamily: "var(--font-mono)",
      caretColor: 'var(--brand)',
      padding: '0.5rem 0',
    },
    '.cm-scroller': { fontFamily: 'inherit', lineHeight: '1.55' },
    '&.cm-focused': { outline: 'none' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--brand)' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'var(--brand-tint)',
    },
    '.cm-gutters': {
      backgroundColor: 'var(--code)',
      color: 'var(--ink-4)',
      border: 'none',
    },
    '.cm-activeLine': { backgroundColor: 'var(--fill-2)' },
    '.cm-activeLineGutter': { backgroundColor: 'var(--surface-2)', color: 'var(--ink-2)' },
    '.cm-foldPlaceholder': {
      backgroundColor: 'var(--surface-3)',
      border: 'none',
      color: 'var(--ink-2)',
      padding: '0 4px',
      borderRadius: 'var(--radius-1)',
    },
    '.cm-selectionMatch': { backgroundColor: 'var(--fill-3)' },
    '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
      backgroundColor: 'var(--brand-tint)',
      outline: '1px solid var(--brand)',
    },
    '.cm-panels': { backgroundColor: 'var(--surface-1)', color: 'var(--ink-1)' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--separator)' },
    '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--separator)' },
    '.cm-searchMatch': {
      backgroundColor: 'var(--signature-tint)',
      outline: '1px solid var(--signature)',
    },
    '.cm-searchMatch.cm-searchMatch-selected': {
      backgroundColor: 'var(--signature)',
      color: 'var(--signature-text)',
    },
    '.cm-tooltip': {
      backgroundColor: 'var(--popover)',
      border: '1px solid var(--separator)',
      borderRadius: 'var(--radius-2)',
      color: 'var(--popover-foreground)',
    },
  },
  { dark: true },
)

// T5 syntax palette. Each role binds to a Tier-2 token so the editor follows
// the brand wherever it lands:
//  - keyword     · cyan (--brand)            ← structure = workhorse
//  - string      · teal (--signature)        ← content = signature touch in code
//  - number/bool · amber (--warning-color)   ← values warm
//  - function    · info (cyan-blue)          ← actions
//  - type/class  · brand-hover (lifted)      ← structural identifiers
//  - property    · amber                     ← accessors share number tone
//  - variable    · ink-1 (body)
//  - operator    · ink-2 (quieter than vars)
//  - comment     · ink-3 italic
//  - heading (md)· teal bold                 ← markdown headings pop with signature
//  - link/url    · --link
//  - invalid     · --destructive
const highlightStyle = HighlightStyle.define([
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: 'var(--ink-3)', fontStyle: 'italic' },
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword], color: 'var(--brand)', fontWeight: '600' },
  { tag: [t.string, t.special(t.string), t.character], color: 'var(--signature)' },
  { tag: [t.regexp], color: 'var(--signature)' },
  { tag: [t.number, t.bool, t.atom, t.null], color: 'var(--warning)' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: 'var(--info)' },
  { tag: [t.typeName, t.className, t.namespace, t.tagName], color: 'var(--brand-hover)' },
  { tag: [t.propertyName, t.attributeName], color: 'var(--warning)' },
  { tag: [t.variableName, t.definition(t.variableName)], color: 'var(--ink-1)' },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket, t.brace, t.paren, t.angleBracket, t.squareBracket], color: 'var(--ink-2)' },
  { tag: [t.meta, t.processingInstruction, t.annotation], color: 'var(--ink-3)' },
  { tag: [t.link, t.url], color: 'var(--link)', textDecoration: 'underline' },
  { tag: [t.heading, t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6], color: 'var(--signature)', fontWeight: 'bold' },
  { tag: [t.strong], fontWeight: 'bold' },
  { tag: [t.emphasis], fontStyle: 'italic' },
  { tag: [t.strikethrough], textDecoration: 'line-through' },
  { tag: [t.invalid], color: 'var(--destructive)' },
  { tag: [t.escape], color: 'var(--info)' },
  { tag: [t.quote], color: 'var(--ink-2)', fontStyle: 'italic' },
])

export const cmTheme: Extension = [editorTheme, syntaxHighlighting(highlightStyle)]
