// Read-only unified diff of the saved file (original) vs the current draft (modified) — the "review my
// unsaved changes" view, toggled from FileView while a file is dirty. Snapshot view: it's read-only, so
// the draft can't change while it's shown, and we rebuild only when the inputs change.
import { useEffect, useRef } from 'react'
import { EditorState, Compartment } from '@codemirror/state'
import { EditorView, lineNumbers, highlightSpecialChars } from '@codemirror/view'
import { unifiedMergeView } from '@codemirror/merge'
import { cmTheme } from '../lib/cmTheme'
import { loadLanguage } from '../lib/fileLang'

interface Props {
  original: string
  modified: string
  filename: string
  className?: string
}

export function FileDiff({ original, modified, filename, className }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!hostRef.current) return
    const lang = new Compartment()
    const state = EditorState.create({
      doc: modified,
      extensions: [
        lineNumbers(),
        highlightSpecialChars(),
        EditorView.lineWrapping,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        cmTheme,
        lang.of([]),
        // Show deletions from `original` inline; no accept/reject controls (read-only review).
        unifiedMergeView({ original, mergeControls: false }),
      ],
    })
    const view = new EditorView({ state, parent: hostRef.current })
    let alive = true
    loadLanguage(filename).then((l) => { if (alive && l) view.dispatch({ effects: lang.reconfigure(l) }) })
    return () => { alive = false; view.destroy() }
  }, [original, modified, filename])

  return <div ref={hostRef} className={className} style={{ height: '100%', overflow: 'auto' }} />
}
