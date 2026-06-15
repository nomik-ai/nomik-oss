import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EditorView, lineNumbers, highlightActiveLineGutter } from '@codemirror/view'
import { EditorState } from '@codemirror/state'
import { yaml as yamlLang } from '@codemirror/lang-yaml'
import { linter, lintGutter, type Diagnostic } from '@codemirror/lint'
import { syntaxHighlighting, defaultHighlightStyle, bracketMatching, foldGutter, indentOnInput } from '@codemirror/language'
import { history, defaultKeymap, historyKeymap } from '@codemirror/commands'
import { keymap } from '@codemirror/view'
import { parse as yamlParse, stringify as yamlStringify } from 'yaml'
import { Callout } from '@nomik/ui'
import type { WorkflowSpec } from '../api/types'
import { lintWorkflowSpec } from '../lib/workflowSpecLint'

interface Props {
  initialSpec: WorkflowSpec | null
  onChange?: (next: WorkflowSpec | null, raw: string, errors: string[]) => void
  readOnly?: boolean
  className?: string
}

// Hosts a CodeMirror 6 instance with YAML highlighting, lint gutter, and
// a structural linter that runs lintWorkflowSpec on every parse. The
// editor renders against `initialSpec` once; subsequent edits live in the
// editor + bubble out via onChange. We never reset the view on parent
// re-renders (would discard the user's in-progress text).
export function WorkflowYamlEditor({ initialSpec, onChange, readOnly, className }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const [errors, setErrors] = useState<string[]>([])

  const initialText = useMemo(() => {
    if (!initialSpec) return defaultScaffold()
    try { return yamlStringify(initialSpec) } catch { return defaultScaffold() }
  }, [initialSpec])

  const lintAndEmit = useCallback((raw: string): Diagnostic[] => {
    const diagnostics: Diagnostic[] = []
    let parsed: unknown
    try {
      parsed = yamlParse(raw)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'YAML parse failed'
      diagnostics.push({ from: 0, to: raw.length, severity: 'error', message })
      setErrors([message])
      onChange?.(null, raw, [message])
      return diagnostics
    }
    const lintErrors = lintWorkflowSpec(parsed)
    if (lintErrors.length > 0) {
      // Surface the first lint failure inline; the panel below shows the rest.
      diagnostics.push({ from: 0, to: Math.min(raw.length, 200), severity: 'warning', message: lintErrors[0] })
    }
    setErrors(lintErrors)
    onChange?.(lintErrors.length === 0 ? (parsed as WorkflowSpec) : null, raw, lintErrors)
    return diagnostics
  }, [onChange])

  useEffect(() => {
    if (!hostRef.current) return
    const state = EditorState.create({
      doc: initialText,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        foldGutter(),
        lintGutter(),
        history(),
        bracketMatching(),
        indentOnInput(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        yamlLang(),
        linter(view => lintAndEmit(view.state.doc.toString())),
        EditorView.editable.of(!readOnly),
        EditorState.readOnly.of(Boolean(readOnly)),
        EditorView.theme({
          '&': { height: '100%', fontSize: '13px' },
          '.cm-content': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
          '.cm-gutters': {
            backgroundColor: 'var(--color-card, transparent)',
            color: 'var(--color-muted-foreground)',
            border: 'none',
            borderRight: '1px solid var(--color-border)',
          },
          '.cm-activeLineGutter': { backgroundColor: 'transparent' },
          '.cm-scroller': { fontFamily: 'inherit' },
        }),
      ],
    })
    const view = new EditorView({ state, parent: hostRef.current })
    viewRef.current = view
    // Run an initial lint so the parent sees the parsed spec immediately.
    lintAndEmit(initialText)
    return () => {
      view.destroy()
      viewRef.current = null
    }
    // initialText is computed from initialSpec; rebuild the view only when the
    // source workflow text or readonly state changes. lintAndEmit is wrapped
    // in useCallback so its identity is stable per-render; listing it in deps
    // is harmless + lets Compiler optimize the component.
  }, [initialText, readOnly, lintAndEmit])

  return (
    <div className={className}>
      <div ref={hostRef} className="h-[28rem] overflow-hidden rounded-md border border-border bg-background" />
      {errors.length > 0 ? (
        <Callout variant="destructive" size="md" className="mt-3 text-xs">
          <ul className="space-y-1">
            {errors.map((e, i) => (
              <li key={i} className="font-mono leading-snug">{e}</li>
            ))}
          </ul>
        </Callout>
      ) : null}
    </div>
  )
}

function defaultScaffold(): string {
  const sample: WorkflowSpec = {
    id: 'wf_new_workflow',
    name: 'New workflow',
    description: '',
    durability: 'standard',
    visibility: 'private',
    trigger: { kind: 'manual' },
    inputs: {},
    steps: [
      {
        id: 'noop',
        kind: 'transform',
        expression: '$',
      },
    ],
  }
  return yamlStringify(sample)
}
