// 🔴 PRESENTATION LAYER — Agenda surface HTTP surface (A0 reads · A3 writes).
//
// Mounted at /v1/workspaces/:id/agenda (routes.ts), under requireRole(member) + workspaceContext
// (FORCEd RLS bound to the active workspace). Reads = the unified time-plane query. Writes = native
// blocks (workspace-local, through the AgendaGate) + provider write-back (a real calendar event via
// the connector dispatch — the authoritative outbound Action Gate + scope check — mirrored back so
// it shows up instantly). The read-model applies free-busy masking server-side (§6) using the
// viewer's principal id; the per-user reminder source uses the viewer's user id.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, type AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import type { AgendaReadModel, AgendaViewer } from '../application/AgendaReadModel';
import type { AccountAgendaReadModel } from '../application/AccountAgendaReadModel';
import type { AgendaGate } from '../application/AgendaGate';
import type { AgendaWriteRepository, AgendaSourceRepository } from '../domain/AgendaRepository';
import type { AgendaProviderWriter, ProviderWriteOutcome, ProviderWriteContext } from '../domain/AgendaProviderWriter';
import type { AgendaItemKind, AgendaQuery } from '../domain/types';
import { resolveActingPrincipal } from '../../connectors/actingPrincipal';

const KINDS: readonly AgendaItemKind[] = [
  'event', 'scheduled_run', 'wake', 'approval_due', 'reminder', 'deadline', 'digest',
];
const MAX_WINDOW_DAYS = 186; // ~6 months — bounds the in-memory merge (a window IS the working set)
const MAX_WINDOW_MS = MAX_WINDOW_DAYS * 86_400_000;

function parseIsoParam(v: unknown): string | null {
  if (typeof v !== 'string' || v.length === 0) return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) return null;
  return new Date(t).toISOString();
}

/** Accept attendees as `string[]` (emails) or `[{ email }]`; keep only well-formed addresses. */
function normalizeAttendees(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const a of raw) {
    const email = typeof a === 'string' ? a : a && typeof a === 'object' ? (a as { email?: unknown }).email : undefined;
    if (typeof email === 'string' && email.includes('@')) out.push(email.trim());
  }
  return out;
}

export class AgendaController {
  constructor(
    private readonly readModel: AgendaReadModel,
    private readonly accountReadModel: AccountAgendaReadModel,
    private readonly writeRepo: AgendaWriteRepository,
    private readonly gate: AgendaGate,
    private readonly provider: AgendaProviderWriter,
    private readonly sources: AgendaSourceRepository,
    private readonly logger: Logger,
  ) {}

  // GET /v1/agenda?from&to&kinds&limit&cursor — the ACCOUNT-LEVEL cross-space time plane (human-only,
  // NOT workspace-scoped): fans out over the caller's workspaces + dedups by ical_uid (§5.4).
  async accountTimeline(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const q = req.query as Record<string, unknown>;
      const from = parseIsoParam(q.from);
      const to = parseIsoParam(q.to);
      if (!from || !to) { res.status(422).json(ApiResponse.validationProblem('`from` and `to` must be ISO-8601 timestamps', req.path, [], requestId)); return; }
      if (from >= to) { res.status(422).json(ApiResponse.validationProblem('`from` must be before `to`', req.path, [], requestId)); return; }
      if (Date.parse(to) - Date.parse(from) > MAX_WINDOW_MS) { res.status(422).json(ApiResponse.validationProblem(`window must be ≤ ${MAX_WINDOW_DAYS} days`, req.path, [], requestId)); return; }
      const rawLimit = q.limit != null ? Number(q.limit) : undefined;
      const query: AgendaQuery = {
        from, to, kinds: this.parseKinds(q.kinds),
        limit: Number.isFinite(rawLimit) ? rawLimit : undefined,
        cursor: typeof q.cursor === 'string' ? q.cursor : null,
      };
      const p = req.principal;
      const viewer: AgendaViewer = { principalId: p?.id ?? null, userId: p && p.type === 'human' ? p.userId : null };
      const page = await this.accountReadModel.accountTimeline(query, viewer);
      res.status(200).json(ApiResponse.success(page, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'load account agenda'); }
  }

  // GET /v1/workspaces/:id/agenda?from=ISO&to=ISO&kinds=event,deadline&limit=&cursor=
  async timeline(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const q = req.query as Record<string, unknown>;
      const from = parseIsoParam(q.from);
      const to = parseIsoParam(q.to);
      if (!from || !to) {
        res.status(422).json(ApiResponse.validationProblem('`from` and `to` must be ISO-8601 timestamps', req.path, [], requestId));
        return;
      }
      if (from >= to) {
        res.status(422).json(ApiResponse.validationProblem('`from` must be before `to`', req.path, [], requestId));
        return;
      }
      if (Date.parse(to) - Date.parse(from) > MAX_WINDOW_MS) {
        res.status(422).json(ApiResponse.validationProblem(`window must be ≤ ${MAX_WINDOW_DAYS} days`, req.path, [], requestId));
        return;
      }

      const rawLimit = q.limit != null ? Number(q.limit) : undefined;
      const query: AgendaQuery = {
        from,
        to,
        kinds: this.parseKinds(q.kinds),
        limit: Number.isFinite(rawLimit) ? rawLimit : undefined,
        cursor: typeof q.cursor === 'string' ? q.cursor : null,
      };

      const p = req.principal;
      const viewer: AgendaViewer = {
        principalId: p?.id ?? null,
        userId: p && p.type === 'human' ? p.userId : null,
      };

      const page = await this.readModel.timeline(query, viewer);
      res.status(200).json(ApiResponse.success(page, requestId));
    } catch (err) {
      this.logger.error?.('agenda.timeline.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to load agenda', req.path, requestId));
    }
  }

  // GET /v1/workspaces/:id/agenda/free?from&to&durationMins&withinStartMin&withinEndMin — free slots (§3).
  async findFree(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const q = req.query as Record<string, unknown>;
      const from = parseIsoParam(q.from);
      const to = parseIsoParam(q.to);
      const durationMins = q.durationMins != null ? Number(q.durationMins) : NaN;
      if (!from || !to) { res.status(422).json(ApiResponse.validationProblem('`from` and `to` must be ISO-8601 timestamps', req.path, [], requestId)); return; }
      if (!Number.isFinite(durationMins) || durationMins <= 0) { res.status(422).json(ApiResponse.validationProblem('`durationMins` must be a positive number', req.path, [], requestId)); return; }
      if (from >= to) { res.status(422).json(ApiResponse.validationProblem('`from` must be before `to`', req.path, [], requestId)); return; }
      if (Date.parse(to) - Date.parse(from) > MAX_WINDOW_MS) { res.status(422).json(ApiResponse.validationProblem(`window must be ≤ ${MAX_WINDOW_DAYS} days`, req.path, [], requestId)); return; }
      const ws = Number(q.withinStartMin), we = Number(q.withinEndMin);
      const withinHours = Number.isFinite(ws) && Number.isFinite(we) && we > ws ? { startMin: ws, endMin: we } : undefined;
      const slots = await this.readModel.freeSlots({ from, to, durationMins, withinHours, maxSlots: 50 });
      res.status(200).json(ApiResponse.success({ slots }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'find free slots'); }
  }

  // GET /v1/workspaces/:id/agenda/sources — the synced calendars + their sync health (§2.2). Backs
  // the calendar filter + the "sync delayed / re-auth" banner. Informational (read-model is separate).
  async listSources(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const sources = await this.sources.listCalendarSources();
      res.status(200).json(ApiResponse.success({ sources }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'list calendar sources'); }
  }

  // GET /v1/workspaces/:id/agenda/events/:eventId — full event detail for the §13 detail panel
  // (attendees · etag · sync_state · the held proposal). Masked server-side for a non-entitled viewer.
  async eventDetail(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const p = req.principal;
      const viewer: AgendaViewer = { principalId: p?.id ?? null, userId: p && p.type === 'human' ? p.userId : null };
      const detail = await this.readModel.eventDetail(String(req.params.eventId), viewer);
      if (!detail) { res.status(404).json(ApiResponse.notFoundProblem('agenda event', String(req.params.eventId), req.path, requestId)); return; }
      res.status(200).json(ApiResponse.success(detail, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'load event detail'); }
  }

  // POST /v1/workspaces/:id/agenda/events { title, startsAt, endsAt?, allDay?, startsOn?, calendar?, attendees? }
  // No `calendar` → a native block (workspace-local, the safe default for agent-authored time, §3).
  // `calendar` → a real provider event (write-back via the connector dispatch — A3 remainder).
  async createEvent(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const title = typeof b.title === 'string' ? b.title.trim() : '';
      const allDay = b.allDay === true;
      const startsAt = parseIsoParam(b.startsAt);
      const startsOn = allDay
        ? (typeof b.startsOn === 'string' ? b.startsOn : typeof b.startsAt === 'string' ? b.startsAt.slice(0, 10) : null)
        : null;
      if (!title || (allDay ? !startsOn : !startsAt)) {
        res.status(422).json(ApiResponse.validationProblem('`title` and a valid `startsAt` (or `startsOn` for all-day) are required', req.path, [], requestId));
        return;
      }
      const workspaceId = req.ctx?.workspaceId ?? '';
      const calendar = typeof b.calendar === 'string' && b.calendar.length > 0 ? b.calendar : null;

      // ── provider write-back — a REAL calendar event (events.insert) ─────────────
      // The connector dispatch IS the authoritative outbound Action Gate (humans self-authorize;
      // an agent's external-attendee write is held — §4 escalation enforced in the writer) + the
      // personal-binding scope check. The provider's response is mirrored back so it shows instantly.
      if (calendar) {
        const out = await this.provider.createEvent(await this.providerCtx(req, workspaceId, calendar), {
          title,
          startsAt: allDay ? null : startsAt,
          endsAt: allDay ? null : parseIsoParam(b.endsAt),
          startsOn, allDay,
          busy: b.busy !== false,
          location: typeof b.location === 'string' ? b.location : null,
          description: typeof b.description === 'string' ? b.description : null,
          attendees: normalizeAttendees(b.attendees),
        });
        this.respondProvider(res, req, requestId, out, 201);
        return;
      }

      // ── native block — workspace-local, through the agenda gate (data tier) ─────
      const guard = await this.gate.guardWrite(req.principal!, workspaceId, { target: 'native', summary: `create native event "${title}"` });
      if (guard.effect === 'hold') {
        res.status(202).json(ApiResponse.success({ status: 'pending_approval', reason: 'calendar write requires approval' }, requestId));
        return;
      }
      const { id } = await this.writeRepo.createNativeBlock({
        principalId: req.principal?.id ?? null, title,
        startsAt: allDay ? null : startsAt, endsAt: allDay ? null : parseIsoParam(b.endsAt),
        startsOn, allDay, busy: b.busy !== false,
      });
      if (guard.effect === 'review') await this.gate.auditWrite(req.principal!, workspaceId, 'agenda.event.create', { eventId: id, target: 'native' });
      res.status(201).json(ApiResponse.success({ id, kind: 'event', title, allDay }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'create event'); }
  }

  // PATCH /v1/workspaces/:id/agenda/events/:eventId { startsAt, endsAt?, calendar? } — move an event.
  // `calendar` set → reschedule the PROVIDER event (events.patch); else a native block.
  async rescheduleEvent(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const eventId = String(req.params.eventId);
      const b = (req.body ?? {}) as Record<string, unknown>;
      const startsAt = parseIsoParam(b.startsAt);
      if (!startsAt) { res.status(422).json(ApiResponse.validationProblem('`startsAt` must be ISO-8601', req.path, [], requestId)); return; }
      const workspaceId = req.ctx?.workspaceId ?? '';
      const calendar = typeof b.calendar === 'string' && b.calendar.length > 0 ? b.calendar : null;
      if (calendar) {
        const out = await this.provider.rescheduleEvent(await this.providerCtx(req, workspaceId, calendar), eventId, startsAt, parseIsoParam(b.endsAt));
        this.respondProvider(res, req, requestId, out, 200);
        return;
      }
      const guard = await this.gate.guardWrite(req.principal!, workspaceId, { target: 'native', summary: `reschedule event ${eventId}` });
      const ok = await this.writeRepo.rescheduleNative(eventId, startsAt, parseIsoParam(b.endsAt));
      if (!ok) { res.status(404).json(ApiResponse.notFoundProblem('agenda event', eventId, req.path, requestId)); return; }
      if (guard.effect === 'review') await this.gate.auditWrite(req.principal!, workspaceId, 'agenda.event.reschedule', { eventId });
      res.status(200).json(ApiResponse.success({ id: eventId, rescheduled: true, startsAt }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'reschedule event'); }
  }

  // DELETE /v1/workspaces/:id/agenda/events/:eventId[?calendar=] — cancel an event.
  // `?calendar=` set → delete the PROVIDER event (events.delete); else soft-cancel a native block (D9).
  async cancelEvent(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const eventId = String(req.params.eventId);
      const workspaceId = req.ctx?.workspaceId ?? '';
      const calendar = typeof req.query.calendar === 'string' && req.query.calendar.length > 0 ? req.query.calendar : null;
      if (calendar) {
        const out = await this.provider.cancelEvent(await this.providerCtx(req, workspaceId, calendar), eventId);
        this.respondProvider(res, req, requestId, out, 200);
        return;
      }
      const guard = await this.gate.guardWrite(req.principal!, workspaceId, { target: 'native', summary: `cancel event ${eventId}` });
      const ok = await this.writeRepo.cancelEvent(eventId);
      if (!ok) { res.status(404).json(ApiResponse.notFoundProblem('agenda event', eventId, req.path, requestId)); return; }
      if (guard.effect === 'review') await this.gate.auditWrite(req.principal!, workspaceId, 'agenda.event.cancel', { eventId });
      res.status(200).json(ApiResponse.success({ id: eventId, cancelled: true }, requestId));
    } catch (err) { this.fail(res, req, requestId, err, 'cancel event'); }
  }

  // ── provider write-back helpers ─────────────────────────────────────────────
  private async providerCtx(req: AuthzRequest, workspaceId: string, calendar: string): Promise<ProviderWriteContext> {
    const p = req.principal!;
    return {
      workspaceId,
      principalId: p.id,
      principalType: p.type,
      // The server-trusted acting principal (CONNECTOR-PRINCIPAL-BINDING §7.3): human → self; agent →
      // the X-Waker-Assertion the runtime forwards (verified + bound to this workspace+agent), else
      // null. Null ⇒ personal bindings are unreachable (the dispatch scope check fails closed) and the
      // agent reaches workspace-shared bindings only. ONE shared resolver — same checks as connectors.
      actingPrincipalId: await resolveActingPrincipal(req),
      calendarId: calendar,
    };
  }

  private respondProvider(res: Response, req: AuthzRequest, requestId: string, out: ProviderWriteOutcome, okStatus: number): void {
    if (out.kind === 'ok') {
      if (out.item) res.status(okStatus).json(ApiResponse.success({ ...out.item, kind: 'event' }, requestId));
      else res.status(200).json(ApiResponse.success({ cancelled: true }, requestId));
      return;
    }
    if (out.kind === 'pending') {
      res.status(202).json(ApiResponse.success({ status: 'pending_approval', approvalId: out.approvalId, reason: 'outbound calendar write held for approval' }, requestId));
      return;
    }
    res.status(out.status).json(ApiResponse.problemDetails('agenda-provider-write-failed', 'Calendar Write Failed', out.status, out.message, req.path, { requestId, code: out.code }));
  }

  private fail(res: Response, req: AuthzRequest, requestId: string, err: unknown, op: string): void {
    if ((err as Error)?.name === 'AgendaGateDenied') {
      res.status(403).json(ApiResponse.forbiddenProblem((err as Error).message, req.path, requestId));
      return;
    }
    this.logger.error?.(`agenda.${op.replace(/\s+/g, '-')}.error`, { error: (err as Error)?.message });
    res.status(500).json(ApiResponse.internalServerProblem(`Failed to ${op}`, req.path, requestId));
  }

  private parseKinds(raw: unknown): AgendaItemKind[] | undefined {
    if (typeof raw !== 'string' || raw.length === 0) return undefined;
    const valid = raw
      .split(',')
      .map((s) => s.trim())
      .filter((s): s is AgendaItemKind => (KINDS as readonly string[]).includes(s));
    return valid.length ? valid : undefined;
  }
}
