// 🟡 INFRASTRUCTURE — Agenda A1: the calendar mirror sink.
//
// The GoogleInboxPoller hands the FULL Google events to this sink (in addition to its existing
// NATS publish). It maps each → a mirror row (pure mapper) and upserts it. Structurally
// satisfies the poller's `CalendarMirrorSink` so the poller stays decoupled from the agenda
// module. A per-event upsert failure is logged + skipped — one bad event never aborts the tick.

import type { Logger } from 'winston';
import type { AgendaMirrorRepository, AgendaSourceRepository } from '../domain/AgendaRepository';
import { mapGoogleEvent, type GoogleEvent } from './googleEventMapper';
import { calendarSyncStatusFromError } from '../domain/syncStatus';

export interface CalendarMirrorContext {
  readonly workspaceId: string;
  readonly bindingId: string;
  readonly boundPrincipalId: string | null;
}

export class AgendaCalendarMirror {
  constructor(private readonly repo: AgendaMirrorRepository & AgendaSourceRepository, private readonly logger: Logger) {}

  async upsertGoogleEvents(events: unknown[], ctx: CalendarMirrorContext): Promise<void> {
    let mirrored = 0;
    for (const raw of events) {
      const row = mapGoogleEvent(raw as GoogleEvent, { calendarId: 'primary', boundPrincipalId: ctx.boundPrincipalId });
      if (!row) continue;
      try {
        await this.repo.upsertSyncedEvent('google_workspace', ctx.bindingId, row);
        mirrored++;
      } catch (err) {
        this.logger.warn?.('agenda.mirror.upsert failed', {
          bindingId: ctx.bindingId, eventId: row.providerEventId, error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (mirrored) this.logger.info?.('agenda.mirror', { workspaceId: ctx.workspaceId, bindingId: ctx.bindingId, mirrored });
  }

  /** Register/refresh the calendar_source row for this binding's calendar — called on EVERY
   *  successful poll (even an empty delta), so a quiet calendar still records "synced ok at T".
   *  Best-effort: a failure here never aborts the poll tick. */
  async registerSource(ctx: CalendarMirrorContext, providerCalendarId = 'primary'): Promise<void> {
    try {
      await this.repo.registerCalendarSource(ctx.bindingId, { provider: 'google_workspace', providerCalendarId, detailScope: true });
    } catch (err) {
      this.logger.warn?.('agenda.source.register failed', {
        bindingId: ctx.bindingId, error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** S3/S5 — classify a calendar poll error → mark ONE calendar's sync health (delayed/reauth_required). */
  async markSourceStatus(ctx: CalendarMirrorContext, err: unknown, providerCalendarId = 'primary'): Promise<void> {
    try {
      await this.repo.markCalendarSourceStatus(ctx.bindingId, providerCalendarId, calendarSyncStatusFromError(err));
    } catch (e) {
      this.logger.warn?.('agenda.source.status failed', {
        bindingId: ctx.bindingId, error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /** S4 — credential/refresh failed for the whole binding: mark all its calendar sources reauth_required. */
  async markBindingStatus(bindingId: string): Promise<void> {
    try {
      await this.repo.markBindingSourcesStatus(bindingId, 'reauth_required');
    } catch (e) {
      this.logger.warn?.('agenda.binding.status failed', {
        bindingId, error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}
