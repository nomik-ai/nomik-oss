// 🟡 INFRASTRUCTURE — Agenda A3 provider write-back (AGENDA-SURFACE.md §3 + §4).
//
// Pushes a real calendar event through the connector dispatch (`calendar_api` events.insert/
// patch/delete) and mirrors the provider's response into calendar_event so the write shows up
// instantly (no wait for the next poll). The dispatch IS the authoritative outbound Action Gate
// + the personal-binding scope check — this writer only adds the agenda-specific §4 escalation
// (external-attendee agent writes never auto-fire: autonomy is withheld so the gate holds) and
// the response→mirror mapping. `dispatch` + `loadAutonomy` are injected (default real) so the
// whole map is unit-tested without a live Google.

import type { Database, AutonomyPosture } from '@nomik/platform';
import type { Logger } from 'winston';
import { dispatchConnectorAction, DISPATCH_HTTP_STATUS } from '../../connectors/actionDispatcher';
import { ActionApprovalRepository } from '../../approvals/ActionApprovalRepository';
import { ActionGrantRepository } from '../../approvals/ActionGrantRepository';
import { withAutonomyDefaults } from '../../../infrastructure/repositories/PostgresAutonomyRepository';
import type { AgendaMirrorRepository, AgendaBindingResolver } from '../domain/AgendaRepository';
import type {
  AgendaProviderWriter,
  ProviderWriteContext,
  ProviderEventSpec,
  ProviderWriteOutcome,
} from '../domain/AgendaProviderWriter';
import { mapGoogleEvent, type GoogleEvent } from './googleEventMapper';
import { toGoogleEventResource, toGooglePatchBody } from './googleEventWrite';

type DispatchFn = typeof dispatchConnectorAction;
type DispatchResult = Awaited<ReturnType<DispatchFn>>;

export class AgendaProviderEventWriter implements AgendaProviderWriter {
  constructor(
    private readonly db: Database,
    private readonly mirror: AgendaMirrorRepository,
    private readonly bindings: AgendaBindingResolver,
    private readonly logger: Logger,
    // Injected for unit tests; default = the real in-process dispatcher + autonomy query.
    private readonly dispatch: DispatchFn = dispatchConnectorAction,
    private readonly loadAutonomy: (workspaceId: string) => Promise<AutonomyPosture | undefined> = async (
      workspaceId,
    ) => {
      try {
        const r = await this.db.query<{ posture: AutonomyPosture }>(
          `SELECT posture FROM workspace.workspace_autonomy WHERE workspace_id = $1`,
          [workspaceId],
        );
        return withAutonomyDefaults(r.rows[0]?.posture);
      } catch {
        return undefined;
      }
    },
  ) {}

  async createEvent(ctx: ProviderWriteContext, spec: ProviderEventSpec): Promise<ProviderWriteOutcome> {
    const input = {
      method: 'events.insert',
      params: { calendarId: ctx.calendarId, requestBody: toGoogleEventResource(spec) },
    };
    return this.dispatchAndMirror(ctx, input, spec.attendees.length > 0);
  }

  async rescheduleEvent(
    ctx: ProviderWriteContext,
    eventId: string,
    startsAt: string,
    endsAt: string | null,
  ): Promise<ProviderWriteOutcome> {
    const input = {
      method: 'events.patch',
      params: { calendarId: ctx.calendarId, eventId, requestBody: toGooglePatchBody(startsAt, endsAt) },
    };
    // A move keeps the same attendees — treat as a no-new-external write (no §4 escalation here). If
    // held, the proposed move lands as an intent-preview overlay on the event (§2.1/§3).
    return this.dispatchAndMirror(ctx, input, false, { providerEventId: eventId, overlay: { kind: 'reschedule', startsAt, endsAt } });
  }

  async cancelEvent(ctx: ProviderWriteContext, eventId: string): Promise<ProviderWriteOutcome> {
    const input = { method: 'events.delete', params: { calendarId: ctx.calendarId, eventId } };
    // delete returns no body → no mirror upsert; the next poll tombstones the row (showDeleted). If
    // held, the proposed cancellation surfaces as an overlay until the gate clears.
    return this.dispatchAndMirror(ctx, input, false, { providerEventId: eventId, overlay: { kind: 'cancel' } });
  }

  // ── the single dispatch+map path ────────────────────────────────────────────
  private async dispatchAndMirror(
    ctx: ProviderWriteContext,
    input: { method: string; params: Record<string, unknown> },
    hasExternalAttendees: boolean,
    pendingOverlay?: { providerEventId: string; overlay: { kind: 'reschedule' | 'cancel'; startsAt?: string | null; endsAt?: string | null } },
  ): Promise<ProviderWriteOutcome> {
    const binding = await this.bindings.resolveProviderBinding(ctx.actingPrincipalId);
    if (!binding) {
      return { kind: 'error', status: 404, code: 'binding-not-found', message: 'no active calendar binding for this workspace/principal' };
    }

    // §4 escalation — an AGENT writing an event with attendees must NOT auto-fire even at
    // autonomy=auto: withhold the posture so the gate falls back to hold (a real approval card).
    // Humans are self-authorizing regardless; a no-attendee agent write rides the normal posture.
    const autonomy = ctx.principalType === 'agent' && hasExternalAttendees ? undefined : await this.loadAutonomy(ctx.workspaceId);

    const result: DispatchResult = await this.dispatch(
      { db: this.db, logger: this.logger },
      {
        workspaceId: ctx.workspaceId,
        bindingId: binding.bindingId,
        actionName: 'calendar_api',
        input,
        principalId: ctx.principalId,
        actingPrincipalId: ctx.actingPrincipalId,
        gate: {
          principalType: ctx.principalType,
          requesterId: ctx.principalId,
          approvals: new ActionApprovalRepository(this.db),
          grants: new ActionGrantRepository(this.db),
          autonomy,
        },
      },
    );

    if (result.ok) {
      const ev = (result.data ?? null) as GoogleEvent | null;
      if (ev && ev.id) {
        const row = mapGoogleEvent(ev, { calendarId: ctx.calendarId, boundPrincipalId: binding.boundPrincipalId });
        if (row) {
          try {
            await this.mirror.upsertSyncedEvent('google_workspace', binding.bindingId, row);
          } catch (err) {
            this.logger.warn?.('agenda.provider.mirror failed', {
              bindingId: binding.bindingId, eventId: ev.id, error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return {
          kind: 'ok',
          item: {
            id: ev.id,
            icalUid: ev.iCalUID ?? null,
            title: ev.summary ?? row?.title ?? null,
            startsAt: row?.startsAt ?? null,
            startsOn: row?.startsOn ?? null,
            allDay: row?.allDay ?? false,
          },
        };
      }
      return { kind: 'ok', item: null }; // delete (no provider body)
    }

    if (result.code === 'approval-required' || result.code === 'approval-in-flight') {
      // §2.1/§3 — stamp the held proposal as an intent-preview overlay (reschedule/cancel of an
      // existing event). Best-effort: a failed stamp never changes the gate outcome.
      if (pendingOverlay && result.approvalId) {
        try {
          await this.mirror.setEventOverlay(binding.bindingId, ctx.calendarId, pendingOverlay.providerEventId, {
            ...pendingOverlay.overlay, approvalId: result.approvalId,
          });
        } catch (err) {
          this.logger.warn?.('agenda.provider.overlay failed', {
            bindingId: binding.bindingId, eventId: pendingOverlay.providerEventId, error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return { kind: 'pending', approvalId: result.approvalId ?? null };
    }
    // W1 — a write-back etag conflict surfaces as a provider external-error; map to 409 Conflict
    // so the caller re-pulls instead of treating it as a generic upstream failure.
    const isConflict = result.code === 'external-error' && /\b412\b|etag|precondition/i.test(result.message);
    const status = isConflict ? 409 : DISPATCH_HTTP_STATUS[result.code] ?? 502;
    return { kind: 'error', status, code: isConflict ? 'conflict' : result.code, message: result.message };
  }
}
