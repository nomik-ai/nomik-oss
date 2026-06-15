// The one CodeMirror instance wrapper. Imperatively owns an EditorView (CM6 manages its own DOM); React
// only mounts the host element and pushes prop changes in through dispatches. Language and read-only are
// held in Compartments so they reconfigure without tearing the editor down. Used by FileView for both
// read and write.
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'
import { EditorState, Compartment } from '@codemirror/state'
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  drawSelection, highlightSpecialChars, rectangularSelection, crosshairCursor,
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { indentOnInput, bracketMatching, foldGutter, foldKeymap } from '@codemirror/language'
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search'
import { cmTheme } from '../lib/cmTheme'
import { loadLanguage } from '../lib/fileLang'

const baseExtensions = [
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  history(),
  foldGutter(),
  drawSelection(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  bracketMatching(),
  rectangularSelection(),
  crosshairCursor(),
  highlightActiveLine(),
  highlightSelectionMatches(),
  EditorView.lineWrapping,
  keymap.of([...defaultKeymap, ...historyKeymap, ...foldKeymap, ...searchKeymap, indentWithTab]),
]

interface Props {
  value: string
  filename: string
  readOnly?: boolean
  onChange?: (value: string) => void
  gotoLine?: number | null // 1-based; scroll to + select this line, then call onGoto
  onGoto?: () => void
  // Grow to content height (so an outer capped container scrolls) instead of filling the parent.
  // Used inline-in-chat, where the parent has no definite height.
  autoHeight?: boolean
  className?: string
}

// Imperative handle (§3.6.8) — lets a host focus the editor and read the current selection.
export interface CodeMirrorHandle {
  focus(): void
  getSelection(): string
}

export const CodeMirrorView = forwardRef<CodeMirrorHandle, Props>(function CodeMirrorView(
  { value, filename, readOnly = true, onChange, gotoLine, onGoto, autoHeight = false, className },
  ref,
) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const langRef = useRef(new Compartment())
  const readOnlyRef = useRef(new Compartment())
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  // Snapshot value + readOnly at mount — the editor is created ONCE with these
  // initial settings; subsequent prop changes are pushed via the dedicated
  // effects below (controlled-value updater + language compartment). Reading
  // through refs lets the mount effect carry an empty deps list cleanly
  // (Compiler-friendly; no captured-stale-closure footgun).
  const initialValueRef = useRef(value)
  const initialReadOnlyRef = useRef(readOnly)

  useImperativeHandle(ref, () => ({
    focus: () => viewRef.current?.focus(),
    getSelection: () => {
      const v = viewRef.current
      if (!v) return ''
      const r = v.state.selection.main
      return v.state.sliceDoc(r.from, r.to)
    },
  }), [])

  // Mount once. Doc/lang/readOnly are pushed in via the effects below so the view is never recreated.
  useEffect(() => {
    if (!hostRef.current) return
    const state = EditorState.create({
      doc: initialValueRef.current,
      extensions: [
        baseExtensions,
        cmTheme,
        langRef.current.of([]),
        readOnlyRef.current.of([EditorState.readOnly.of(initialReadOnlyRef.current), EditorView.editable.of(!initialReadOnlyRef.current)]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) onChangeRef.current?.(u.state.doc.toString())
        }),
      ],
    })
    const view = new EditorView({ state, parent: hostRef.current })
    viewRef.current = view
    return () => {
      view.destroy()
      viewRef.current = null
    }
    // Mount-only: editor created once with initialValue/initialReadOnly
    // captured via refs. Compartments + controlled-value effect sync changes.
  }, [])

  // Swap language grammar when the filename changes.
  useEffect(() => {
    let alive = true
    loadLanguage(filename).then((lang) => {
      if (!alive || !viewRef.current) return
      viewRef.current.dispatch({ effects: langRef.current.reconfigure(lang ?? []) })
    })
    return () => { alive = false }
  }, [filename])

  // Push external value changes in (e.g. switching files / refetch) without clobbering local edits that
  // already equal the incoming value.
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const current = view.state.doc.toString()
    if (value !== current) {
      view.dispatch({ changes: { from: 0, to: current.length, insert: value } })
    }
  }, [value])

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: readOnlyRef.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    })
  }, [readOnly])

  // Jump to a line (from a search hit): select it and scroll it to center, then tell the host to clear.
  useEffect(() => {
    const view = viewRef.current
    if (!view || !gotoLine || gotoLine < 1) return
    const ln = Math.min(gotoLine, view.state.doc.lines)
    const line = view.state.doc.line(ln)
    view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
    view.focus()
    onGoto?.()
    // onGoto is read live (stable callback per-render); intentionally
    // unlisted so the effect fires only on gotoLine target changes, not on
    // every parent re-render's new onGoto identity.
  }, [gotoLine, onGoto])

  // autoHeight → grow to content (cmTheme's height:100% resolves to auto under an indefinite parent),
  // so an outer capped+scrollable container handles overflow. Otherwise fill the parent (internal scroll).
  return <div ref={hostRef} className={className} style={{ height: autoHeight ? 'auto' : '100%', overflow: 'hidden' }} />
})
