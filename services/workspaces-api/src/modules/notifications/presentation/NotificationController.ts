// 🔴 PRESENTATION LAYER - WS8 5-route controller.
//
//   GET    /v1/notifications              ?unread        → inbox
//   POST   /v1/notifications/:id/:action  read|snooze|dismiss
//   GET    /v1/notifications/prefs
//   PUT    /v1/notifications/prefs
//   POST   /v1/digests/run                {workspaceId?} → compose + post digest
//
// Authn + requireRole + requireHuman + workspaceContext are applied at the
// route layer (notificationRoutes.ts). Per-user surface — Class C; controllers
// read req.principal (narrowed to type='human' by requireHuman).

import type { Response } from 'express';
import { z } from 'zod';
import { ApiResponse, type AuthzRequest, IDENTITY_ERROR_CODES } from '@nomik/platform';
import { buildAgentNotice } from '../domain/agentNotice';
import type { NotificationsModule } from '../application/NotificationsModule';
import type { NotificationPrefs, NotificationStatus } from '../domain/types';
import type { NotificationActionGrantRepository } from '../infrastructure/NotificationActionGrantRepository';
import type { NotificationLiveHub } from '../application/NotificationLiveHub';

// Resolve-from-notification port. The Container provides an adapter over
// ActionApprovalService.resolveAndMaybeExecute (the SAME path the operator's
// inline Approve uses), run within the request's bound workspace RLS context.
export interface ApprovalActionResolver {
  resolve(input: {
    approvalId: string;
    userId: string;
    decision: 'approve' | 'deny';
  }): Promise<{ ok: boolean; status?: string }>;
}

// Notifications are per-user (user_id-keyed in storage). Routes mount
// `requireHuman()` so an agent caller gets a structured 403 instead of a
// silent ownership mismatch. Inside each method, after requireHuman has
// narrowed the principal at the route boundary, we still TS-narrow locally
// so `principal.userId` is type-safe.
// See IDENTITY-UNIFICATION.md §3.1 + §3.3.
const STATUS_BY_ACTION: Record<string, NotificationStatus> = {
  read: 'read',
  snooze: 'snoozed',
  dismiss: 'dismissed',
};

// OPERATOR-NOTIFY — request body for POST /v1/notifications/emit (the agent's
// notify_operator tool). Mirrors the workflow `notify` step fields.
const EmitNoticeBody = z.object({
  message: z.string().min(1).max(500),
  priority: z.enum(['low', 'normal', 'high']).optional(),
  deepLink: z.string().max(500).optional(),
});

// Per-(workspace, agent) notify rate limit — a looping or prompt-injected agent
// can't flood the operator. Sliding 60s window; in-memory (per process) is enough:
// the cap is a courtesy guardrail, not a security boundary (the agent token already
// pins the workspace, and ingest dedupes). NOTIFY_MAX bursts then 429s until the
// window rolls. Keys are pruned lazily on access (no unbounded growth for active keys).
const NOTIFY_WINDOW_MS = 60_000;
const NOTIFY_MAX_PER_WINDOW = 10;
const noticeHits = new Map<string, number[]>();
function noticeRateOk(key: string): boolean {
  const now = Date.now();
  const recent = (noticeHits.get(key) ?? []).filter((t) => now - t < NOTIFY_WINDOW_MS);
  if (recent.length >= NOTIFY_MAX_PER_WINDOW) {
    noticeHits.set(key, recent);
    return false;
  }
  recent.push(now);
  noticeHits.set(key, recent);
  return true;
}

// Tightened UUID v1-v5 shape — same regex used by MemberContextController
// (uuid.v4()-class strings only). Catches the R1 P2-1 / R2 confirmed crash:
// a non-UUID path param propagated to `WHERE id = $1::uuid` and the resulting
// `22P02 invalid input syntax for type uuid` became an unhandled rejection
// that killed the entire workspaces-api process.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Max concurrent live-stream connections per (workspace, user) — a generous ceiling
// (≈one per tab) that bounds listener + heartbeat-timer growth without hurting normal use.
const MAX_STREAMS_PER_USER = 5;

// Local narrower — route mount guarantees requireHuman has run, so principal
// type is 'human' here. We still TS-narrow inline so `userId` access is safe
// + a defense-in-depth 500 fires if the route was ever misconfigured.
function humanUserId(req: AuthzRequest): string | null {
  const p = req.principal;
  if (!p || p.type !== 'human') return null;
  return p.userId;
}

export class NotificationController {
  constructor(
    private readonly mod: NotificationsModule,
    // Action-token consume + approval resolve (NOTIFICATION-ENGINE.md §4). Optional
    // so dev/CI without the wiring still serves the inbox; /act returns 501 then.
    private readonly actionGrants?: NotificationActionGrantRepository,
    private readonly approvalResolver?: ApprovalActionResolver,
    // Live inbox stream hub (NOTIFICATION-ENGINE §8). Optional — without it /stream
    // returns 501 and the FE falls back to its poll.
    private readonly liveHub?: NotificationLiveHub,
  ) {}

  // GET /v1/notifications/stream — SSE (over fetch, so the standard X-Workspace-Id
  // chain authenticates). Holds the connection open and writes a `ping` whenever a
  // notification lands for this user, so the bell + panel refetch instantly. A pure
  // "something changed" signal — no payload rides the wire (the refetch is the
  // authorized read), so it's RLS-safe.
  async stream(req: AuthzRequest, res: Response): Promise<void> {
    const userId = humanUserId(req);
    if (!userId || !req.ctx) {
      res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'auth + workspace required', req.path, { code: IDENTITY_ERROR_CODES.AUTH_REQUIRED }));
      return;
    }
    if (!this.liveHub) {
      res.status(501).json(ApiResponse.problemDetails('not-configured', 'Not Implemented', 501, 'live stream is not configured on this deployment', req.path, { code: 'not_configured' }));
      return;
    }
    const workspaceId = req.ctx.workspaceId;
    // Cap concurrent streams per (workspace, user) so a many-tab client or a reconnect
    // loop can't grow listeners + 25s heartbeat timers without bound. The FE treats 429
    // as terminal and falls back to its poll.
    if (this.liveHub.countForUser(workspaceId, userId) >= MAX_STREAMS_PER_USER) {
      res.status(429).json(ApiResponse.problemDetails('too-many-streams', 'Too Many Requests', 429, 'too many open notification streams', req.path, { code: 'too_many_streams' }));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Defeat proxy buffering (nginx/traefik) so pings flush immediately.
      'X-Accel-Buffering': 'no',
    });
    // Flush headers past the global compression() middleware immediately; each write
    // then calls res.flush() (added by compression) so a ping isn't held in the gzip
    // buffer — the standard SSE-behind-compression pattern.
    (res as unknown as { flushHeaders?: () => void }).flushHeaders?.();
    const write = (chunk: string) => {
      try { res.write(chunk); (res as unknown as { flush?: () => void }).flush?.(); } catch { /* socket gone */ }
    };
    write(': connected\n\n');
    const unsub = this.liveHub.subscribe(workspaceId, userId, () => write('data: ping\n\n'));
    // Heartbeat so idle-connection killers (proxies, load balancers) keep it open.
    const heartbeat = setInterval(() => write(': hb\n\n'), 25_000);
    const cleanup = () => {
      clearInterval(heartbeat);
      unsub();
      try { res.end(); } catch { /* already closed */ }
    };
    req.on('close', cleanup);
    res.on('error', cleanup);
  }

  // POST /v1/notifications/act — resolve an approval straight from a push action
  // button via a single-use token. The session authenticates the user; the token
  // (consumed atomically, user-bound) authorizes the specific approval+action.
  // Mounted with the standard chain so req.principal + req.ctx + RLS GUC are bound.
  async act(req: AuthzRequest, res: Response): Promise<void> {
    const userId = humanUserId(req);
    if (!userId || !req.ctx) {
      res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'auth + workspace required', req.path, { code: IDENTITY_ERROR_CODES.AUTH_REQUIRED }));
      return;
    }
    if (!this.actionGrants || !this.approvalResolver) {
      res.status(501).json(ApiResponse.problemDetails('not-configured', 'Not Implemented', 501, 'inline actions are not configured on this deployment', req.path, { code: 'not_configured' }));
      return;
    }
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    const action = req.body?.action;
    if (!token) {
      res.status(422).json(ApiResponse.problemDetails('invalid-token', 'Validation Failed', 422, 'token is required', req.path, { code: 'invalid_token' }));
      return;
    }
    if (action !== 'approve' && action !== 'deny') {
      res.status(422).json(ApiResponse.problemDetails('invalid-action', 'Validation Failed', 422, 'action must be approve|deny', req.path, { code: 'invalid_action' }));
      return;
    }
    try {
      // Workspace-scoped consume: a token minted for workspace A presented with an
      // X-Workspace-Id of B no longer MATCHES (so it isn't burned) — it just returns
      // null → 410, and the user can retry from the right workspace.
      const grant = await this.actionGrants.consume(token, action, userId, req.ctx.workspaceId);
      if (!grant) {
        // Invalid / expired / already-used / not this user's token / wrong workspace.
        res.status(410).json(ApiResponse.problemDetails('token-spent', 'Gone', 410, 'this action link is no longer valid', req.path, { code: 'token_spent' }));
        return;
      }
      if (!grant.approvalId) {
        res.status(400).json(ApiResponse.problemDetails('no-approval', 'Bad Request', 400, 'token has no approval to resolve', req.path, { code: 'no_approval' }));
        return;
      }
      const outcome = await this.approvalResolver.resolve({ approvalId: grant.approvalId, userId, decision: action });
      res.json(ApiResponse.success({ resolved: outcome.ok, status: outcome.status ?? null, approvalId: grant.approvalId, decision: action }));
    } catch (err: any) {
      // Don't leak the raw internal err.message into the 500 body (DEEP-AUDIT §re-verify P1-28) — fixed string.
      res.status(500).json(ApiResponse.problemDetails('act-failed', 'Internal Server Error', 500, 'action failed', req.path, { code: 'act_failed' }));
    }
  }

  async listInbox(req: AuthzRequest, res: Response): Promise<void> {
    const userId = humanUserId(req);
    if (!userId) {
      res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'auth required', req.path, { code: IDENTITY_ERROR_CODES.AUTH_REQUIRED }));
      return;
    }
    try {
      const unread = req.query.unread === '1' || req.query.unread === 'true';
      const limitRaw = req.query.limit ? Number(req.query.limit) : undefined;
      const limit = Number.isFinite(limitRaw) ? limitRaw : undefined;
      const rows = await this.mod.listInbox(userId, { unread, limit });
      res.json(ApiResponse.success({ notifications: rows }));
    } catch (err: any) {
      res.status(500).json(ApiResponse.problemDetails('list-failed', 'Internal Server Error', 500, 'list failed', req.path, { code: 'list_failed' }));
    }
  }

  async setStatus(req: AuthzRequest, res: Response): Promise<void> {
    const userId = humanUserId(req);
    if (!userId) {
      res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'auth required', req.path, { code: IDENTITY_ERROR_CODES.AUTH_REQUIRED }));
      return;
    }
    const { id, action } = req.params;
    if (!UUID_RE.test(id)) {
      res.status(422).json(ApiResponse.problemDetails('invalid-id', 'Validation Failed', 422, 'notification id must be a uuid', req.path, { code: 'invalid_id' }));
      return;
    }
    const status = STATUS_BY_ACTION[action];
    if (!status) {
      res.status(400).json(ApiResponse.problemDetails('bad-action', 'Bad Request', 400, `unknown action "${action}"`, req.path, { code: 'bad_action' }));
      return;
    }
    const snoozedUntil =
      status === 'snoozed' && typeof req.body?.snoozedUntil === 'string'
        ? req.body.snoozedUntil
        : undefined;
    try {
      const row = await this.mod.repo.setStatus(id, userId, status, snoozedUntil);
      if (!row) {
        res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, 'notification not found', req.path, { code: 'not_found' }));
        return;
      }
      res.json(ApiResponse.success({ notification: row }));
    } catch (err: any) {
      res.status(500).json(ApiResponse.problemDetails('status-update-failed', 'Internal Server Error', 500, 'update failed', req.path, { code: 'status_update_failed' }));
    }
  }

  async getPrefs(req: AuthzRequest, res: Response): Promise<void> {
    const userId = humanUserId(req);
    if (!userId || !req.ctx) {
      res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'auth + workspace required', req.path, { code: IDENTITY_ERROR_CODES.AUTH_REQUIRED }));
      return;
    }
    const prefs = await this.mod.repo.getPrefs(req.ctx.workspaceId, userId);
    res.json(ApiResponse.success({ prefs }));
  }

  async putPrefs(req: AuthzRequest, res: Response): Promise<void> {
    const userId = humanUserId(req);
    if (!userId || !req.ctx) {
      res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'auth + workspace required', req.path, { code: IDENTITY_ERROR_CODES.AUTH_REQUIRED }));
      return;
    }
    const body = req.body ?? {};
    const next: NotificationPrefs = {
      workspaceId: req.ctx.workspaceId,
      userId,
      perClass: body.perClass ?? {},
      channels: Array.isArray(body.channels) ? body.channels : ['inapp'],
      quietHours: body.quietHours ?? null,
      digestCadence: body.digestCadence === 'off' ? 'off' : 'daily-8am',
      updatedAt: new Date().toISOString(),
    };
    const saved = await this.mod.repo.upsertPrefs(next);
    res.json(ApiResponse.success({ prefs: saved }));
  }

  // runDigest is human-triggered (operator clicks "send me my digest now") +
  // the operator's bearer is forwarded downstream as their identity — Class C.
  async runDigest(req: AuthzRequest, res: Response): Promise<void> {
    if (!humanUserId(req) || !req.ctx) {
      res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'auth + workspace required', req.path, { code: IDENTITY_ERROR_CODES.AUTH_REQUIRED }));
      return;
    }
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!bearer) {
      res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'bearer required for downstream post', req.path, { code: IDENTITY_ERROR_CODES.AUTH_REQUIRED }));
      return;
    }
    const result = await this.mod.runDigest(req.ctx.workspaceId, bearer);
    res.json(ApiResponse.success(result));
  }

  // OPERATOR-NOTIFY — the PRODUCER side (vs the human read-routes above): an AGENT
  // deliberately notifies the workspace's operator(s) via its notify_operator tool.
  // requireRole('member') has resolved the agent principal + req.ctx.workspaceId AND
  // already rejected a token scoped to another workspace (authz §WORKSPACE_MISMATCH),
  // so the workspace is trustworthy. Rate-limited per (workspace, agent). ingestEvent
  // self-wraps the workspace RLS context → inbox row + push/email per each operator's
  // per-class pref. NO requireHuman — this is the inverse of the read surface.
  async emit(req: AuthzRequest, res: Response): Promise<void> {
    const p = req.principal;
    if (!p || p.type !== 'agent' || !req.ctx) {
      res.status(403).json(ApiResponse.problemDetails('forbidden', 'Forbidden', 403, 'agent principal + workspace required', req.path, { code: 'agent_required' }));
      return;
    }
    const parsed = EmitNoticeBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(ApiResponse.problemDetails('bad_request', 'Bad Request', 400, parsed.error.issues[0]?.message ?? 'invalid body', req.path));
      return;
    }
    if (!noticeRateOk(`${req.ctx.workspaceId}:${p.id}`)) {
      res.status(429).json(ApiResponse.problemDetails('rate_limited', 'Too Many Requests', 429, `notify rate limit exceeded (max ${NOTIFY_MAX_PER_WINDOW}/min)`, req.path));
      return;
    }
    const { event, eventRef, payload } = buildAgentNotice({
      workspaceId: req.ctx.workspaceId,
      actorId: p.agentId ?? p.id,
      actorType: 'agent',
      message: parsed.data.message,
      priority: parsed.data.priority,
      deepLink: parsed.data.deepLink,
    });
    const result = await this.mod.ingestEvent(event, eventRef, payload);
    res.json(ApiResponse.success({ delivered: result.inserted, fannedOutTo: result.fannedOutTo }));
  }
}
