// gaps/12 A2 — the wizard's exit reports what it learned (template picked, first goal
// seeded) to workspaces-api, which folds it into the Oracle's intake as a CONTEXT UPDATE
// (kind: member_arrival_context — never a second greeting). Fire-and-forget: the wizard
// navigates away immediately; a miss here costs only one line of Nomik's opening context,
// so nothing is surfaced to the user (the seedFirstGoal soft-fail doctrine, but stricter —
// not even a result object).
//
// Auth rides the httpOnly session cookie (the global fetchAuthed shim adds
// credentials:'include'); workspaces-api proxies under /v1 like every member-context call.

const TIMEOUT_MS = 5000

export interface HandoffContextBody {
  templateKind?: string
  /** D26 — the founder's one-line business description, so the Oracle's opening references it. */
  description?: string
  goalSeeded: boolean
}

export function sendHandoffContext(workspaceId: string, body: HandoffContextBody): void {
  void fetch(`/v1/workspaces/${encodeURIComponent(workspaceId)}/onboarding/handoff`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    // keepalive lets the request survive the immediate navigation away from the wizard.
    keepalive: true,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => {
    // Intentionally silent — see the header comment.
  })
}
