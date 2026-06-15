// 🟡 INFRASTRUCTURE LAYER — Agenda surface A0 (AGENDA-SURFACE.md §2.3).
//
// Three window-bounded fetches under the request's `app.current_workspace` GUC (workspaceContext
// middleware) — FORCEd RLS is the tenant boundary; reads also pass an explicit workspace_id fence
// (defense-in-depth + hands the planner the tenant constant). VALUES are always bound params.
// The application AgendaReadModel maps these rows → AgendaItem, masks, merges, keyset-slices.
//
// Column provenance (verified): workflow.name (mig 120) · workflow_run.wake_at + workflow_id
// (mig 177/120) · action_approval.evidence->>'summary' + expires_at (mig 128) · notification.title
// + snoozed_until + user_id (mig 054) · goal.charter->>'deadline' (mig 207, free JSONB — text-parsed
// in the read-model, never DB-cast).

import { Database, type QueryResult } from '@nomik/platform';
import type { Logger } from 'winston';
import type { AgendaRepository, AgendaMirrorRepository, AgendaWriteRepository, AgendaBindingResolver, AgendaSourceRepository, CalendarSourceRow } from '../domain/AgendaRepository';
import type { CalendarEventRow, CalendarEventDetailRow, InternalAgendaRow, GoalDeadlineRow, CalendarEventUpsert, AgendaProposal } from '../domain/types';
import { parseAudience } from '../domain/eventVisibility';
import type { BusyInterval } from '../domain/freeBusy';

// The RLS-native tenant predicate (records-plane idiom). The GUC is set by workspaceContext.
const WS = `current_setting('app.current_workspace', true)::uuid`;

/** Coerce a pg timestamptz (Date or ISO string, per the driver) → ISO 8601 string, or null. */
const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string | Date).toISOString());

interface CalEventDbRow {
  id: string; provider: string; ical_uid: string | null; title: string | null;
  starts_at: string | Date | null; ends_at: string | Date | null; starts_on: string | null;
  all_day: boolean; busy: boolean; status: string | null;
  audience: unknown; source_principal_id: string | null; created_by_principal_id: string | null;
  local_overlay: unknown;
}

/** Parse a calendar_event.local_overlay JSONB → an AgendaProposal (held agent proposal), or null.
 *  pg returns jsonb already parsed (object), so this assumes object — same convention as parseAudience. */
function parseOverlay(raw: unknown): AgendaProposal | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if ((o.kind !== 'reschedule' && o.kind !== 'cancel') || typeof o.approvalId !== 'string') return null;
  return {
    kind: o.kind,
    startsAt: typeof o.startsAt === 'string' ? o.startsAt : null,
    endsAt: typeof o.endsAt === 'string' ? o.endsAt : null,
    approvalId: o.approvalId,
  };
}
interface InternalDbRow { kind: string; ref_id: string; title: string | null; at: string | Date; }
interface GoalDeadlineDbRow { goal_id: string; title: string; deadline_raw: string; }

export class PostgresAgendaRepository implements AgendaRepository, AgendaMirrorRepository, AgendaWriteRepository, AgendaBindingResolver, AgendaSourceRepository {
  constructor(private readonly db: Database, private readonly logger: Logger) {}

  async calendarEventsInWindow(fromIso: string, toIso: string): Promise<CalendarEventRow[]> {
    // Overlap for timed events ([start,end) intersects [from,to)); same-day membership for all-day.
    // Tombstones (cancelled / deleted_remote) are excluded.
    const r: QueryResult<CalEventDbRow> = await this.db.query(
      `SELECT id, provider, ical_uid, title, starts_at, ends_at, starts_on, all_day, busy, status,
              audience, source_principal_id, created_by_principal_id, local_overlay
         FROM workspace.calendar_event
        WHERE workspace_id = ${WS}
          AND status IS DISTINCT FROM 'cancelled'
          AND sync_state <> 'deleted_remote'
          AND (
                (all_day = false AND starts_at IS NOT NULL
                   AND starts_at < $2::timestamptz
                   AND COALESCE(ends_at, starts_at) >= $1::timestamptz)
             OR (all_day = true AND starts_on IS NOT NULL
                   AND starts_on <  ($2::timestamptz)::date
                   AND starts_on >= ($1::timestamptz)::date)
              )
        ORDER BY starts_at NULLS LAST, starts_on NULLS LAST, id
        LIMIT 2000`,
      [fromIso, toIso],
    );
    return r.rows.map((x) => ({
      id: x.id,
      provider: x.provider,
      icalUid: x.ical_uid,
      title: x.title,
      startsAt: iso(x.starts_at),
      endsAt: iso(x.ends_at),
      startsOn: x.starts_on,
      allDay: x.all_day,
      busy: x.busy,
      status: x.status,
      audience: parseAudience(x.audience),
      sourcePrincipalId: x.source_principal_id,
      createdByPrincipalId: x.created_by_principal_id,
      localOverlay: parseOverlay(x.local_overlay),
    }));
  }

  async internalItemsInWindow(fromIso: string, toIso: string, viewerUserId: string | null): Promise<InternalAgendaRow[]> {
    const r: QueryResult<InternalDbRow> = await this.db.query(
      `SELECT 'scheduled_run' AS kind, wf.id::text AS ref_id, wf.name AS title, wf.next_run_at AS at
         FROM workspace.workflow wf
        WHERE wf.workspace_id = ${WS} AND wf.trigger_kind = 'schedule' AND wf.archived_at IS NULL
          AND wf.next_run_at IS NOT NULL AND wf.next_run_at >= $1::timestamptz AND wf.next_run_at < $2::timestamptz
       UNION ALL
       SELECT 'wake' AS kind, wr.id::text, COALESCE(w.name, 'Workflow') AS title, wr.wake_at AS at
         FROM workspace.workflow_run wr
         LEFT JOIN workspace.workflow w ON w.id = wr.workflow_id
        WHERE wr.workspace_id = ${WS} AND wr.status = 'waiting'
          AND wr.wake_at IS NOT NULL AND wr.wake_at >= $1::timestamptz AND wr.wake_at < $2::timestamptz
       UNION ALL
       SELECT 'approval_due' AS kind, a.id::text, COALESCE(a.evidence->>'summary', 'Approval expires') AS title, a.expires_at AS at
         FROM workspace.action_approval a
        WHERE a.workspace_id = ${WS} AND a.status = 'pending'
          AND a.expires_at >= $1::timestamptz AND a.expires_at < $2::timestamptz
       UNION ALL
       SELECT 'reminder' AS kind, n.id::text, n.title AS title, n.snoozed_until AS at
         FROM workspace.notification n
        WHERE n.workspace_id = ${WS} AND n.status = 'snoozed'
          AND n.snoozed_until IS NOT NULL AND n.snoozed_until >= $1::timestamptz AND n.snoozed_until < $2::timestamptz
          AND n.user_id = $3::uuid
        ORDER BY at
        LIMIT 2000`,
      [fromIso, toIso, viewerUserId],
    );
    return r.rows.map((x) => ({
      kind: x.kind as InternalAgendaRow['kind'],
      refId: x.ref_id,
      title: x.title,
      at: iso(x.at) as string,
    }));
  }

  async goalDeadlines(): Promise<GoalDeadlineRow[]> {
    // charter is free JSONB — read the deadline as text, validate + window-filter in the read-model
    // (no DB cast, so a malformed value never throws). Open/active goals only.
    const r: QueryResult<GoalDeadlineDbRow> = await this.db.query(
      `SELECT id AS goal_id, fields->>'title' AS title, fields->'charter'->>'deadline' AS deadline_raw
         FROM workspace.record
        WHERE workspace_id = ${WS} AND object_type = 'goal'
          AND fields->'charter' ? 'deadline' AND NULLIF(fields->'charter'->>'deadline', '') IS NOT NULL
          AND COALESCE(status, 'proposed') NOT IN ('done', 'abandoned')
        LIMIT 1000`,
    );
    return r.rows.map((x) => ({ goalId: x.goal_id, title: x.title, deadlineRaw: x.deadline_raw }));
  }

  async busyIntervalsInWindow(fromIso: string, toIso: string): Promise<BusyInterval[]> {
    const r = await this.db.query<{ starts_at: string | Date | null; ends_at: string | Date | null }>(
      `SELECT
         CASE WHEN all_day THEN starts_on::timestamptz ELSE starts_at END AS starts_at,
         CASE WHEN all_day THEN (starts_on + INTERVAL '1 day')::timestamptz ELSE COALESCE(ends_at, starts_at) END AS ends_at
         FROM workspace.calendar_event
        WHERE workspace_id = ${WS} AND busy = true
          AND status IS DISTINCT FROM 'cancelled' AND sync_state <> 'deleted_remote'
          AND (
                (all_day = false AND starts_at IS NOT NULL
                   AND starts_at < $2::timestamptz AND COALESCE(ends_at, starts_at) >= $1::timestamptz)
             OR (all_day = true AND starts_on IS NOT NULL
                   AND starts_on < ($2::timestamptz)::date AND starts_on >= ($1::timestamptz)::date)
              )
        LIMIT 2000`,
      [fromIso, toIso],
    );
    const out: BusyInterval[] = [];
    for (const x of r.rows) {
      const s = iso(x.starts_at), e = iso(x.ends_at);
      if (s && e) out.push({ startsAt: s, endsAt: e });
    }
    return out;
  }

  async pendingApprovalIds(): Promise<string[]> {
    // RLS-scoped to app.current_workspace. The read-model surfaces a local_overlay proposal only
    // while its approvalId is in this set → resolved/denied/expired proposals auto-hide (no hook).
    const r = await this.db.query<{ id: string }>(
      `SELECT id::text AS id FROM workspace.action_approval WHERE workspace_id = ${WS} AND status = 'pending'`,
    );
    return r.rows.map((x) => x.id);
  }

  async eventDetail(eventId: string): Promise<CalendarEventDetailRow | null> {
    // Full detail for the §13 detail panel — the columns the timeline list omits. RLS-scoped; the
    // read-model applies masking (§6) above this. Tombstones (cancelled/deleted_remote) are excluded.
    const r: QueryResult<CalEventDbRow & {
      provider_calendar_id: string | null;
      etag: string | null; sync_state: string; location: string | null; organizer_email: string | null;
      tz: string | null; response_status: string | null; attendees: unknown;
    }> = await this.db.query(
      `SELECT id, provider, provider_calendar_id, ical_uid, title, starts_at, ends_at, starts_on, all_day, busy, status,
              audience, source_principal_id, created_by_principal_id, local_overlay,
              etag, sync_state, location, organizer_email, tz, response_status, attendees
         FROM workspace.calendar_event
        WHERE id = $1 AND workspace_id = ${WS}
          AND status IS DISTINCT FROM 'cancelled' AND sync_state <> 'deleted_remote'
        LIMIT 1`,
      [eventId],
    );
    const x = r.rows[0];
    if (!x) return null;
    const attendees = Array.isArray(x.attendees)
      ? (x.attendees as { email?: unknown; name?: unknown; response?: unknown }[]).map((a) => ({
          email: typeof a.email === 'string' ? a.email : null,
          name: typeof a.name === 'string' ? a.name : null,
          response: typeof a.response === 'string' ? a.response : null,
        }))
      : [];
    return {
      id: x.id, provider: x.provider, providerCalendarId: x.provider_calendar_id, icalUid: x.ical_uid, title: x.title,
      startsAt: iso(x.starts_at), endsAt: iso(x.ends_at), startsOn: x.starts_on, allDay: x.all_day,
      busy: x.busy, status: x.status, audience: parseAudience(x.audience),
      sourcePrincipalId: x.source_principal_id, createdByPrincipalId: x.created_by_principal_id,
      localOverlay: parseOverlay(x.local_overlay),
      etag: x.etag, syncState: x.sync_state, location: x.location, organizerEmail: x.organizer_email,
      tz: x.tz, responseStatus: x.response_status, attendees,
    };
  }

  // ── A1 mirror write (AgendaMirrorRepository) ──────────────────────────────────
  // Idempotent on (binding_id, provider_calendar_id, provider_event_id) so a re-sync of the
  // same provider event updates in place — never duplicates. workspace_id derives from the GUC
  // (RLS-native, unspoofable). `audience` is the masking stamp; `local_overlay` is deliberately
  // NOT overwritten (a pending agent edit survives a remote re-sync → surfaced as divergence).
  async upsertSyncedEvent(provider: string, bindingId: string, row: CalendarEventUpsert): Promise<void> {
    await this.db.query(
      `INSERT INTO workspace.calendar_event
         (workspace_id, binding_id, provider, provider_calendar_id, provider_event_id, ical_uid, etag,
          title, starts_at, ends_at, starts_on, all_day, tz, location, status, response_status, busy,
          organizer_email, attendees, recurrence, is_recurring_master, audience, sync_state,
          source_principal_id, last_synced_at, updated_at)
       VALUES (${WS}, $1, $2, $3, $4, $5, $6,
          $7, $8::timestamptz, $9::timestamptz, $10::date, $11, $12, $13, $14, $15, $16,
          $17, $18::jsonb, $19::jsonb, $20, $21::jsonb, $22,
          $23, now(), now())
       ON CONFLICT (binding_id, provider_calendar_id, provider_event_id) DO UPDATE SET
          ical_uid = EXCLUDED.ical_uid, etag = EXCLUDED.etag, title = EXCLUDED.title,
          starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, starts_on = EXCLUDED.starts_on,
          all_day = EXCLUDED.all_day, tz = EXCLUDED.tz, location = EXCLUDED.location,
          status = EXCLUDED.status, response_status = EXCLUDED.response_status, busy = EXCLUDED.busy,
          organizer_email = EXCLUDED.organizer_email, attendees = EXCLUDED.attendees,
          recurrence = EXCLUDED.recurrence, is_recurring_master = EXCLUDED.is_recurring_master,
          audience = EXCLUDED.audience, sync_state = EXCLUDED.sync_state,
          source_principal_id = EXCLUDED.source_principal_id, last_synced_at = now(), updated_at = now()`,
      [
        bindingId, provider, row.providerCalendarId, row.providerEventId, row.icalUid, row.etag,
        row.title, row.startsAt, row.endsAt, row.startsOn, row.allDay, row.tz, row.location,
        row.status, row.responseStatus, row.busy, row.organizerEmail,
        JSON.stringify(row.attendees), row.recurrence ? JSON.stringify(row.recurrence) : null,
        row.isRecurringMaster, row.audience ? JSON.stringify(row.audience) : null, row.syncState,
        row.sourcePrincipalId,
      ],
    );
  }

  async setEventOverlay(
    bindingId: string,
    providerCalendarId: string,
    providerEventId: string,
    overlay: { kind: 'reschedule' | 'cancel'; startsAt?: string | null; endsAt?: string | null; approvalId: string } | null,
  ): Promise<void> {
    // Stamp/clear a held agent proposal on the mirror row (intent-preview overlay). sync_state tracks
    // the proposal (pushing) so the row reads as diverged; the read-model gates display on the
    // approval still being pending. RLS-native via the GUC.
    await this.db.query(
      `UPDATE workspace.calendar_event
          SET local_overlay = $4::jsonb,
              sync_state = CASE WHEN $4::jsonb IS NULL THEN 'synced' ELSE 'pushing' END,
              updated_at = now()
        WHERE workspace_id = ${WS} AND binding_id = $1
          AND provider_calendar_id = $2 AND provider_event_id = $3`,
      [bindingId, providerCalendarId, providerEventId, overlay ? JSON.stringify(overlay) : null],
    );
  }

  // ── A3 write side (AgendaWriteRepository) ─────────────────────────────────────
  async createNativeBlock(input: {
    principalId: string | null; title: string; startsAt: string | null; endsAt: string | null;
    startsOn: string | null; allDay: boolean; busy: boolean;
  }): Promise<{ id: string }> {
    const r = await this.db.query<{ id: string }>(
      `INSERT INTO workspace.calendar_event
         (workspace_id, provider, title, starts_at, ends_at, starts_on, all_day, busy, status, created_by_principal_id, sync_state)
       VALUES (${WS}, 'native', $1, $2::timestamptz, $3::timestamptz, $4::date, $5, $6, 'confirmed', $7, 'synced')
       RETURNING id`,
      [input.title, input.startsAt, input.endsAt, input.startsOn, input.allDay, input.busy, input.principalId],
    );
    return { id: r.rows[0].id };
  }

  async rescheduleNative(eventId: string, startsAt: string | null, endsAt: string | null): Promise<boolean> {
    const r = await this.db.query(
      `UPDATE workspace.calendar_event
          SET starts_at = $2::timestamptz, ends_at = $3::timestamptz, updated_at = now()
        WHERE id = $1 AND workspace_id = ${WS} AND provider = 'native'`,
      [eventId, startsAt, endsAt],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async cancelEvent(eventId: string): Promise<boolean> {
    // Soft-cancel a NATIVE block: tombstone so the read-model drops it (D9 — no agent hard-delete;
    // hard erasure is the GDPR path). Restricted to provider='native' — cancelling a synced provider
    // event must push events.delete to the provider (the deferred dispatch path), else the next poll
    // re-syncs it as 'synced' and un-tombstones.
    const r = await this.db.query(
      `UPDATE workspace.calendar_event
          SET status = 'cancelled', sync_state = 'deleted_remote', updated_at = now()
        WHERE id = $1 AND workspace_id = ${WS} AND provider = 'native'`,
      [eventId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async resolveProviderBinding(
    actingPrincipalId: string | null,
  ): Promise<{ bindingId: string; boundPrincipalId: string | null } | null> {
    // RLS-scoped to app.current_workspace. Prefer the acting principal's PERSONAL binding; fall
    // back to a workspace-shared one (bound_principal_id IS NULL). A null acting principal
    // (autonomous) only ever matches the shared binding — personal stays unreachable, and the
    // dispatch's ConnectionResolver re-enforces that. Only google_workspace today (calendar_api).
    const r = await this.db.query<{ id: string; bound_principal_id: string | null }>(
      `SELECT id, bound_principal_id
         FROM workspace.connector_binding
        WHERE workspace_id = ${WS}
          AND kind = 'google_workspace' AND status = 'active'
          AND (bound_principal_id IS NULL OR bound_principal_id = $1::uuid)
        ORDER BY (bound_principal_id = $1::uuid) DESC NULLS LAST
        LIMIT 1`,
      [actingPrincipalId],
    );
    const row = r.rows[0];
    return row ? { bindingId: row.id, boundPrincipalId: row.bound_principal_id } : null;
  }

  async registerCalendarSource(
    bindingId: string,
    input: { provider: string; providerCalendarId: string; detailScope?: boolean },
  ): Promise<void> {
    // A successful poll registered this calendar (sync ok at now()). ON CONFLICT refreshes the
    // health + detail_scope but preserves the user/enrichment fields (selected, display_name,
    // writable, color). RLS-bound via the GUC; workspace_id is the tenant constant.
    await this.db.query(
      `INSERT INTO workspace.calendar_source
         (workspace_id, binding_id, provider, provider_calendar_id, detail_scope, sync_status, last_polled_at)
       VALUES (${WS}, $1, $2, $3, $4, 'ok', now())
       ON CONFLICT (binding_id, provider_calendar_id) DO UPDATE SET
         detail_scope = EXCLUDED.detail_scope, sync_status = 'ok', last_polled_at = now()`,
      [bindingId, input.provider, input.providerCalendarId, input.detailScope ?? true],
    );
  }

  async markCalendarSourceStatus(bindingId: string, providerCalendarId: string, status: string): Promise<void> {
    // Failure path — record health WITHOUT advancing last_polled_at or detail_scope (not a success).
    // Upsert so a calendar that only ever failed still surfaces the banner; the CHECK constraint
    // bounds `status` to the enum at the SQL layer.
    await this.db.query(
      `INSERT INTO workspace.calendar_source
         (workspace_id, binding_id, provider, provider_calendar_id, sync_status)
       VALUES (${WS}, $1, 'google_workspace', $2, $3)
       ON CONFLICT (binding_id, provider_calendar_id) DO UPDATE SET sync_status = EXCLUDED.sync_status`,
      [bindingId, providerCalendarId, status],
    );
  }

  async markBindingSourcesStatus(bindingId: string, status: string): Promise<void> {
    await this.db.query(
      `UPDATE workspace.calendar_source SET sync_status = $2
        WHERE workspace_id = ${WS} AND binding_id = $1`,
      [bindingId, status],
    );
  }

  async listCalendarSources(): Promise<CalendarSourceRow[]> {
    const r = await this.db.query<{
      binding_id: string; provider: string; provider_calendar_id: string; display_name: string | null;
      selected: boolean; writable: boolean; detail_scope: boolean; sync_status: string; last_polled_at: string | Date | null;
    }>(
      `SELECT binding_id, provider, provider_calendar_id, display_name, selected, writable,
              detail_scope, sync_status, last_polled_at
         FROM workspace.calendar_source
        WHERE workspace_id = ${WS}
        ORDER BY provider, provider_calendar_id`,
    );
    return r.rows.map((x) => ({
      bindingId: x.binding_id, provider: x.provider, providerCalendarId: x.provider_calendar_id,
      displayName: x.display_name, selected: x.selected, writable: x.writable, detailScope: x.detail_scope,
      syncStatus: x.sync_status, lastPolledAt: iso(x.last_polled_at),
    }));
  }
}
