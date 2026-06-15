// Read-only side-by-side YAML diff for two workflow_version rows.
//
// Uses CodeMirror 6's unifiedMergeView (same primitive workspace/FileDiff
// uses for unsaved-changes review) so the diff styling is consistent with
// the rest of the surface. The two specs are stringified to canonical YAML
// (yaml package's stringify) before the diff so identical structure
// produces identical text — no spurious changes from key reorder or
// whitespace.

import { useEffect, useRef } from 'react'
import { EditorState } from '@codemirror/state'
import { EditorView, lineNumbers, highlightSpecialChars } from '@codemirror/view'
import { unifiedMergeView } from '@codemirror/merge'
import { yaml as yamlLang } from '@codemirror/lang-yaml'
import { stringify as yamlStringify } from 'yaml'
import type { WorkflowSpec } from '../api/types'

interface Props {
  baseSpec: WorkflowSpec
  headSpec: WorkflowSpec
  baseLabel: string
  headLabel: string
}

export function WorkflowVersionDiff({ baseSpec, headSpec, baseLabel, headLabel }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!hostRef.current) return
    const original = safeStringify(baseSpec)
    const modified = safeStringify(headSpec)
    const state = EditorState.create({
      doc: modified,
      extensions: [
        lineNumbers(),
        highlightSpecialChars(),
        EditorView.lineWrapping,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        yamlLang(),
        unifiedMergeView({ original, mergeControls: false }),
      ],
    })
    const view = new EditorView({ state, parent: hostRef.current })
    return () => { view.destroy() }
  }, [baseSpec, headSpec])

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 border-b border-border bg-card/40 px-4 py-2 text-xs text-muted-foreground">
        <span>Base: <span className="text-foreground font-medium">{baseLabel}</span></span>
        <span aria-hidden>→</span>
        <span>Head: <span className="text-foreground font-medium">{headLabel}</span></span>
      </div>
      <div ref={hostRef} className="flex-1 overflow-auto" />
    </div>
  )
}

function safeStringify(spec: WorkflowSpec): string {
  try {
    return yamlStringify(spec)
  } catch {
    return JSON.stringify(spec, null, 2)
  }
}
