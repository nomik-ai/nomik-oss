// 🟡 INFRASTRUCTURE — Google Workspace inbound poller.
//
// Closes the INBOUND half of Google Workspace autonomy WITHOUT requiring Cloud
// Pub/Sub. Every interval it pulls "what changed" from Gmail (history) +
// Calendar (updatedMin) for each active google_workspace binding and republishes
// the EXACT envelope the webhook receiver emits — `t.<ws>.events.<class>.
// google_workspace` — so the downstream AutomationRunner → ConnectorActionBroker
// → mention.agent → agent-wake chain runs UNCHANGED. (Gmail Pub/Sub push is a
// latency optimization layered on top later — see the spec's Phase 2b.)
//
// Follows notifications/DigestScheduler: setInterval tick, superuser workspace
// discovery (FORCE RLS hides a no-context query), per-binding runInWorkspace,
// and a DB-row claim (last_polled_at gate) so multiple API replicas never
// double-poll the same mailbox. Dev-safe: no SUPERUSER_DATABASE_URL / no events
// pool → it logs + no-ops.

import { JSONCodec, headers as natsHeaders, type NatsConnection } from 'nats';
import { withSuperuserClient, decryptSecretMulti, currentTraceHeaders, type Database } from '@nomik/platform';
import { connectorVaultAadCandidates } from '../../vaultAad';
import type { Logger } from 'winston';
import type { EventsBusPool } from '../../EventsBusPool';
import { getConnector } from '../../registry';
import { liveEnv } from '../../../../infrastructure/config/environment';
import { ensureFreshOAuthCredential } from '../../oauthRefresh';
import { getGoogleWorkspaceClient } from './client';
import { classifyGoogleWorkspaceEvent } from './webhook';
import type { AuthMethod, ConnectorActionContext } from '../../types';

const jsonCodec = JSONCodec();
const DEFAULT_INTERVAL_MS = 120_000;
const MAX_MESSAGES_PER_TICK = 25;

type Resource = 'gmail' | 'calendar';

interface BusLike {
  nc: NatsConnection;
}

/** A1 — optional Agenda mirror sink. The poller hands the FULL Google calendar events here (in
 *  addition to its NATS publish) so the agenda time-plane mirror (workspace.calendar_event) stays
 *  in sync. Structural — satisfied by AgendaCalendarMirror — so the poller stays decoupled from
 *  the agenda module (no import). Absent ⇒ no mirror, byte-identical prior behavior. */
export interface CalendarMirrorSink {
  upsertGoogleEvents(
    events: unknown[],
    ctx: { workspaceId: string; bindingId: string; boundPrincipalId: string | null },
  ): Promise<void>;
  /** Register/refresh the calendar_source health on a successful poll (optional — A5). */
  registerSource?(
    ctx: { workspaceId: string; bindingId: string; boundPrincipalId: string | null },
    providerCalendarId?: string,
  ): Promise<void>;
  /** Mark ONE calendar's sync health on a poll failure — the sink classifies the error (delayed for
   *  transient, reauth_required for auth/scope — S3/S5). The poller stays decoupled (passes the raw error). */
  markSourceStatus?(
    ctx: { workspaceId: string; bindingId: string; boundPrincipalId: string | null },
    err: unknown,
    providerCalendarId?: string,
  ): Promise<void>;
  /** Mark ALL of a binding's calendar sources on a credential/refresh failure (reauth_required — S4). */
  markBindingStatus?(bindingId: string): Promise<void>;
}

export interface GoogleInboxPollerOptions {
  intervalMs?: number;
  calendarMirror?: CalendarMirrorSink;
}

export class GoogleInboxPoller {
  private timer?: ReturnType<typeof setInterval>;
  private readonly intervalMs: number;
  private readonly claimGuardSecs: number;
  private inFlight = false;
  private readonly calendarMirror?: CalendarMirrorSink;

  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    private readonly pool: EventsBusPool,
    opts: GoogleInboxPollerOptions = {},
  ) {
    this.calendarMirror = opts.calendarMirror;
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
    // A replica that polled within half the interval blocks peers from
    // re-polling; a single instance still re-polls every tick.
    this.claimGuardSecs = Math.max(1, Math.floor((this.intervalMs / 1000) * 0.5));
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async tick(): Promise<void> {
    if (this.inFlight) return;
    if (!liveEnv.superuserDatabaseUrl()) {
      this.logger.debug?.('google-poll: skip — SUPERUSER_DATABASE_URL unset (RLS hides discovery)');
      return;
    }
    this.inFlight = true;
    try {
      const bindings = await this.discoverBindings();
      for (const b of bindings) {
        const bus = await this.pool.getBus(b.workspaceId);
        if (!bus?.nc) continue; // workspace not attached to the events pool
        try {
          await this.db.runInWorkspace({ workspaceId: b.workspaceId }, () =>
            this.pollBinding(b.workspaceId, b.bindingId, b.authMode, bus),
          );
        } catch (err) {
          this.logger.warn?.('google-poll: binding failed', {
            workspaceId: b.workspaceId,
            bindingId: b.bindingId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } finally {
      this.inFlight = false;
    }
  }

  private async discoverBindings(): Promise<Array<{ workspaceId: string; bindingId: string; authMode: AuthMethod }>> {
    const r = await withSuperuserClient((c) =>
      c.query<{ workspace_id: string; id: string; auth_mode: AuthMethod }>(
        `SELECT workspace_id, id, auth_mode FROM workspace.connector_binding
          WHERE kind = 'google_workspace' AND status = 'active'`,
      ),
    );
    return r === null ? [] : r.rows.map((x) => ({ workspaceId: x.workspace_id, bindingId: x.id, authMode: x.auth_mode }));
  }

  /** Must run inside db.runInWorkspace({ workspaceId }). For a 'google_dwd'
   *  binding this polls the connection's default_subject mailbox (per-watched-
   *  mailbox fan-out is the documented Phase 4 follow-up). */
  private async pollBinding(workspaceId: string, bindingId: string, authMode: AuthMethod, bus: BusLike): Promise<void> {
    const loaded = await this.loadFreshCredential(workspaceId, bindingId);
    if (!loaded) {
      // S4 — vault decrypt / token refresh failed: the binding is unusable until re-auth. Mark its
      // calendar sources so the FE surfaces the re-auth CTA (best-effort, no-op if none registered).
      await this.calendarMirror?.markBindingStatus?.(bindingId);
      return;
    }
    const { credential, boundPrincipalId } = loaded;
    const ctx = { bindingId, workspaceId, principalId: '', authMode, credential } as ConnectorActionContext;
    const { gmail, calendar } = getGoogleWorkspaceClient(ctx);

    const gmailClaim = await this.claim(workspaceId, bindingId, 'gmail');
    if (gmailClaim.claimed) {
      try {
        const next = await this.pollGmail(gmail, gmailClaim.cursor, bus, workspaceId, bindingId);
        if (next) await this.setCursor(bindingId, 'gmail', next);
      } catch (err) {
        this.logger.warn?.('google-poll: gmail failed', {
          bindingId, error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const calClaim = await this.claim(workspaceId, bindingId, 'calendar');
    if (calClaim.claimed) {
      try {
        const next = await this.pollCalendar(calendar, calClaim.cursor, bus, workspaceId, bindingId, boundPrincipalId);
        if (next) await this.setCursor(bindingId, 'calendar', next);
      } catch (err) {
        this.logger.warn?.('google-poll: calendar failed', {
          bindingId, error: err instanceof Error ? err.message : String(err),
        });
        // S3/S5 — record the calendar's sync health (the sink classifies: delayed for transient
        // 429/5xx; reauth_required for 401/403/scope-drop). Per-calendar, so gmail keeps syncing.
        await this.calendarMirror?.markSourceStatus?.({ workspaceId, bindingId, boundPrincipalId }, err);
      }
    }
  }

  /** Decrypt the binding credential + renew the access token if near expiry
   *  (shared with the dispatcher's refresh path). Returns null if unusable. */
  private async loadFreshCredential(workspaceId: string, bindingId: string): Promise<{ credential: unknown; boundPrincipalId: string | null } | null> {
    const bindingR = await this.db.query<{ credentials_vault_ref: string | null; bound_principal_id: string | null }>(
      `SELECT credentials_vault_ref, bound_principal_id FROM workspace.connector_binding WHERE id = $1 LIMIT 1`,
      [bindingId],
    );
    const vaultRef = bindingR.rows[0]?.credentials_vault_ref;
    if (!vaultRef) return null;
    const boundPrincipalId = bindingR.rows[0]?.bound_principal_id ?? null;
    const r = await this.db.query<{ ciphertext: string | Buffer }>(
      `SELECT ciphertext FROM workspace.vault_secrets WHERE workspace_id = $1 AND key_name = $2`,
      [workspaceId, vaultRef],
    );
    const row = r.rows[0];
    if (!row) return null;
    let credential: unknown;
    try {
      const wire = typeof row.ciphertext === 'string' ? row.ciphertext : row.ciphertext.toString('utf8');
      const cleartext = decryptSecretMulti(wire, connectorVaultAadCandidates({ workspaceId, bindingId, boundPrincipalId }));
      try { credential = JSON.parse(cleartext); } catch { credential = cleartext; }
    } catch (err) {
      this.logger.warn?.('google-poll: vault decrypt failed', {
        bindingId, error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    const connector = getConnector('google_workspace');
    if (!connector) return { credential, boundPrincipalId };
    try {
      const fresh = await ensureFreshOAuthCredential(
        { db: this.db, logger: this.logger },
        { workspaceId, bindingId, vaultRef, connector, credential, boundPrincipalId },
      );
      return { credential: fresh, boundPrincipalId };
    } catch (err) {
      this.logger.warn?.('google-poll: token refresh failed', {
        bindingId, error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /** INSERT-or-claim. claimed=true with the existing cursor when this replica
   *  wins the tick (a fresh insert returns cursor=null → baseline run).
   *  claimed=false when a peer polled within the guard window. */
  private async claim(workspaceId: string, bindingId: string, resource: Resource): Promise<{ claimed: boolean; cursor: string | null }> {
    const r = await this.db.query<{ cursor: string | null }>(
      `INSERT INTO workspace.google_workspace_sync (workspace_id, binding_id, resource)
         VALUES ($1, $2, $3)
       ON CONFLICT (binding_id, resource) DO UPDATE
         SET last_polled_at = now()
         WHERE workspace.google_workspace_sync.last_polled_at < now() - ($4 * interval '1 second')
       RETURNING cursor`,
      [workspaceId, bindingId, resource, this.claimGuardSecs],
    );
    if (r.rowCount !== 1) return { claimed: false, cursor: null };
    return { claimed: true, cursor: r.rows[0]?.cursor ?? null };
  }

  private async setCursor(bindingId: string, resource: Resource, cursor: string): Promise<void> {
    await this.db.query(
      `UPDATE workspace.google_workspace_sync SET cursor = $3, updated_at = now()
        WHERE binding_id = $1 AND resource = $2`,
      [bindingId, resource, cursor],
    );
  }

  /** Returns the next historyId cursor to persist (or null to leave unchanged). */
  private async pollGmail(
    gmail: any, cursor: string | null, bus: BusLike, workspaceId: string, bindingId: string,
  ): Promise<string | null> {
    if (!cursor) {
      // Baseline — record the current historyId, publish nothing (we only act
      // on mail that arrives AFTER the connection is established).
      const prof = await gmail.users.getProfile({ userId: 'me' });
      return prof.data.historyId ? String(prof.data.historyId) : null;
    }
    let resp;
    try {
      resp = await gmail.users.history.list({
        userId: 'me', startHistoryId: cursor, historyTypes: ['messageAdded'], maxResults: 100,
      });
    } catch (err: any) {
      // 404 = historyId too old/expired → re-baseline rather than spin.
      if (err?.code === 404 || err?.response?.status === 404) {
        const prof = await gmail.users.getProfile({ userId: 'me' });
        return prof.data.historyId ? String(prof.data.historyId) : null;
      }
      throw err;
    }
    const history: any[] = resp.data.history ?? [];
    const msgIds = new Set<string>();
    for (const h of history) {
      for (const added of h.messagesAdded ?? []) {
        const m = added.message;
        if (!m?.id) continue;
        const labels: string[] = m.labelIds ?? [];
        // Inbound only — skip the agent's own sent mail + drafts.
        if (labels.includes('SENT') || labels.includes('DRAFT')) continue;
        msgIds.add(m.id);
      }
    }
    let published = 0;
    for (const id of msgIds) {
      if (published >= MAX_MESSAGES_PER_TICK) break;
      let from = '', subject = '', snippet = '', threadId = '';
      try {
        const msg = await gmail.users.messages.get({
          userId: 'me', id, format: 'metadata', metadataHeaders: ['From', 'Subject'],
        });
        threadId = msg.data.threadId ?? '';
        snippet = msg.data.snippet ?? '';
        const hdrs: any[] = msg.data.payload?.headers ?? [];
        from = hdrs.find((x) => String(x.name).toLowerCase() === 'from')?.value ?? '';
        subject = hdrs.find((x) => String(x.name).toLowerCase() === 'subject')?.value ?? '';
      } catch { /* metadata fetch best-effort */ }
      // New inbound mail = `mention` (wakes the assigned agent). `from || 'unknown'`
      // keeps the classification deterministic even if the metadata fetch failed.
      const cls = classifyGoogleWorkspaceEvent({ emailAddress: from || 'unknown', historyId: cursor });
      this.publish(bus, workspaceId, bindingId, cls.class, cls.reason, {
        messageId: id, threadId, from, subject, snippet, historyId: cursor,
      });
      published++;
    }
    return resp.data.historyId ? String(resp.data.historyId) : cursor;
  }

  /** Returns the next updatedMin cursor (this tick's start time). */
  private async pollCalendar(
    calendar: any, cursor: string | null, bus: BusLike, workspaceId: string, bindingId: string,
    boundPrincipalId: string | null,
  ): Promise<string | null> {
    const nowIso = new Date().toISOString();
    if (!cursor) return nowIso; // baseline
    const resp = await calendar.events.list({
      // showDeleted:true so the agenda mirror can tombstone cancellations; the NATS publish below
      // still skips cancelled events, so the existing agent-wake behavior is byte-identical.
      calendarId: 'primary', updatedMin: cursor, singleEvents: true, orderBy: 'updated',
      maxResults: 50, showDeleted: true,
    });
    const events: any[] = resp.data.items ?? [];
    for (const e of events) {
      if (e.status === 'cancelled') continue; // publish only live events (pre-A1 behavior)
      const cls = classifyGoogleWorkspaceEvent({ resourceState: 'exists' });
      this.publish(bus, workspaceId, bindingId, cls.class, cls.reason, {
        eventId: e.id, summary: e.summary, start: e.start, end: e.end,
        status: e.status, htmlLink: e.htmlLink, updated: e.updated,
      });
    }
    // A1 — mirror the FULL event set (incl. cancellations → tombstones) into the agenda time-plane,
    // then register the calendar_source health (every successful poll, even an empty delta).
    if (this.calendarMirror) {
      if (events.length) {
        await this.calendarMirror.upsertGoogleEvents(events, { workspaceId, bindingId, boundPrincipalId });
      }
      await this.calendarMirror.registerSource?.({ workspaceId, bindingId, boundPrincipalId });
    }
    return nowIso;
  }

  /** Same envelope shape + subject the InboundWebhookController publishes, so the
   *  AutomationRunner accepts it identically (only `actor.id` differs: poll vs webhook). */
  private publish(
    bus: BusLike, workspaceId: string, bindingId: string, cls: string, reason: string, payload: Record<string, unknown>,
  ): void {
    const subject = `t.${workspaceId}.events.${cls}.google_workspace`;
    const envelope = {
      type: `google_workspace.${reason}`,
      class: cls,
      workspaceId,
      actor: { type: 'system' as const, id: `poll:google_workspace:${bindingId}` },
      needs_judgment: cls === 'approval',
      priority: 'normal' as const,
      emittedAt: new Date().toISOString(),
      payload,
    };
    const h = natsHeaders();
    h.set('content-type', 'application/json');
    h.set('x-event-class', cls);
    h.set('x-connector-kind', 'google_workspace');
    bus.nc.publish(subject, jsonCodec.encode(envelope), { headers: currentTraceHeaders(h) });
  }
}
