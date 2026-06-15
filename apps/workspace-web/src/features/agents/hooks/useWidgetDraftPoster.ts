import { useCallback, useEffect, useMemo, useRef } from 'react'
import { withAuth } from '@/shared/api/auth-headers'

export interface WidgetDraftPoster {
  /** Stream one field edit (debounced) to the widget draft. */
  onFieldChange: (field: string, value: unknown) => void
  /** Clear the draft (call on a successful submit/dismiss — the lifecycle's DELETE). */
  clear: () => void
}

// Two-way binding Phase 1 — returns `{ onFieldChange, clear }` for BlockKitRenderer. `onFieldChange`
// DEBOUNCES the operator's in-progress widget input and PUTs it to the widget-draft endpoint, so the
// agent can read what they're typing (via `widget_draft_get`) on its next turn — without waiting for
// submit. `clear` DELETEs the draft on a successful submit so it doesn't linger to TTL. Best-effort:
// a dropped beat just means the agent sees a slightly older draft; the durable answer rides submit.
// Only active when the widget has a stable id (the draft is keyed by it); a no-op otherwise.
export function useWidgetDraftPoster(widgetId: string | undefined): WidgetDraftPoster {
  const pending = useRef<Record<string, unknown>>({})
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const flush = useCallback(() => {
    timer.current = null
    if (!widgetId) return
    const fields = pending.current
    pending.current = {}
    if (Object.keys(fields).length === 0) return
    void fetch(`/api/sandbox/widgets/${encodeURIComponent(widgetId)}/draft`, {
      method: 'PUT',
      headers: { ...(withAuth() as Record<string, string>), 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ fields }),
    }).catch(() => { /* live capture is best-effort; submit is the durable path */ })
  }, [widgetId])

  // Flush any buffered deltas on unmount so the last edit before the widget closes isn't lost.
  useEffect(() => () => { if (timer.current) { clearTimeout(timer.current); flush() } }, [flush])

  const onFieldChange = useCallback(
    (field: string, value: unknown) => {
      if (!widgetId) return
      pending.current[field] = value
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(flush, 250) // coalesce keystrokes into ~4 writes/sec max
    },
    [widgetId, flush],
  )

  const clear = useCallback(() => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null }
    pending.current = {}
    if (!widgetId) return
    void fetch(`/api/sandbox/widgets/${encodeURIComponent(widgetId)}/draft`, {
      method: 'DELETE',
      headers: withAuth() as Record<string, string>,
      credentials: 'include',
    }).catch(() => { /* TTL is the safety net */ })
  }, [widgetId])

  return useMemo(() => ({ onFieldChange, clear }), [onFieldChange, clear])
}
