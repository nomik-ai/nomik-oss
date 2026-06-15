// next-UX frame 28 (the Goal HUB scoreband's TIME boundary) — the per-goal deadline lives on the
// goal's free JSONB charter (charter.deadline, an ISO `YYYY-MM-DD`), the budget's twin: no migration,
// set on the HUB, read by the scoreband. Pure date math + parsing (now is passed in → deterministic,
// unit-tested); the component supplies Date.now().

export interface DeadlineView {
  /** The set deadline (`YYYY-MM-DD`), or null when none is set. */
  deadline: string | null
  /** Whole days until the deadline (negative = overdue); null when no deadline. */
  daysLeft: number | null
  /** Graduated state — same 9-state vocabulary as the budget: warn near, error once overdue. */
  tone: 'none' | 'ok' | 'warning' | 'over'
  /** Render-ready label: "12d left" · "due today" · "3d overdue" · "No deadline". */
  label: string
}

const DAY_MS = 86_400_000
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** Read the deadline off a goal's charter — tolerant of the free JSONB (non-ISO-date → null). */
export function readDeadline(charter: Record<string, unknown> | null | undefined): string | null {
  const v = charter?.deadline
  return typeof v === 'string' && ISO_DATE.test(v) ? v : null
}

/** Merge a deadline into a charter for a PATCH — sets a valid ISO date, or removes the key when
 *  cleared, so a cleared deadline leaves no stale field. Returns a new object. */
export function withDeadline(charter: Record<string, unknown> | null | undefined, deadline: string | null): Record<string, unknown> {
  const next = { ...(charter ?? {}) }
  if (deadline && ISO_DATE.test(deadline)) next.deadline = deadline
  else delete next.deadline
  return next
}

/** Combine a goal's deadline (charter) with the current time into a render-ready view. The deadline
 *  is a calendar day — days-left counts from the START of today to the deadline day (so "due today"
 *  is 0, not −0.x because of the time of day). Warn at ≤3 days, error once the day has passed. */
export function deadlineView(charter: Record<string, unknown> | null | undefined, nowMs: number): DeadlineView {
  const deadline = readDeadline(charter)
  if (!deadline) return { deadline: null, daysLeft: null, tone: 'none', label: 'No deadline' }
  const startOfToday = Math.floor(nowMs / DAY_MS) * DAY_MS
  const deadlineMs = Date.parse(`${deadline}T00:00:00Z`)
  const daysLeft = Math.round((deadlineMs - startOfToday) / DAY_MS)
  const tone: DeadlineView['tone'] = daysLeft < 0 ? 'over' : daysLeft <= 3 ? 'warning' : 'ok'
  const label =
    daysLeft === 0 ? 'due today'
      : daysLeft > 0 ? `${daysLeft}d left`
        : `${-daysLeft}d overdue`
  return { deadline, daysLeft, tone, label }
}
