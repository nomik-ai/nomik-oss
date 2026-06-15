// 🟢 DOMAIN LAYER — Agenda calendar_source sync-health classification (AGENDA-SURFACE.md §9 S3/S4/S5).
//
// Maps a poll error → the calendar_source.sync_status the FE surfaces (sync banner). PURE +
// deterministic so it's unit-tested without a live provider. Auth/scope failures (401/403/
// invalid_grant/insufficient-scope) ⇒ `reauth_required` (the binding/scope is the problem — surface
// the re-auth CTA, S4/S5); everything else (429, 5xx, 410, network) ⇒ `delayed` (transient, retry
// next tick, S3). Scope is per-calendar, so a dropped calendar scope marks ONLY this source —
// gmail + other resources keep syncing (S5).

export type CalendarSyncStatus = 'ok' | 'delayed' | 'paused' | 'broken' | 'reauth_required';

function httpStatusOf(err: unknown): number | null {
  const e = err as { code?: unknown; status?: unknown; response?: { status?: unknown } } | null;
  for (const c of [e?.code, e?.status, e?.response?.status]) {
    if (typeof c === 'number' && c >= 100) return c;
    if (typeof c === 'string' && /^\d{3}$/.test(c)) return Number(c);
  }
  return null;
}

/** Classify a calendar poll error → the sync_status to record. */
export function calendarSyncStatusFromError(err: unknown): CalendarSyncStatus {
  const status = httpStatusOf(err);
  const msg = String((err as { message?: unknown } | null)?.message ?? err ?? '').toLowerCase();
  if (
    status === 401 || status === 403 ||
    /invalid_grant|invalid_token|unauthorized|forbidden|insufficient\s*(scope|permission)|access_denied/.test(msg)
  ) {
    return 'reauth_required';
  }
  return 'delayed';
}
