// 🔴 PRESENTATION LAYER - WS8 routes.
//
// 5 routes mounted under /v1. All workspace-scoped (X-Workspace-Id header set
// by the caller — the workspaceContext middleware reads it and binds the RLS
// GUC, so every query in the controllers respects the workspace boundary).
//
//   GET    /v1/notifications              ?unread       → inbox
//   POST   /v1/notifications/:id/:action  action ∈ read|snooze|dismiss
//   GET    /v1/notifications/prefs
//   PUT    /v1/notifications/prefs
//   POST   /v1/digests/run                              → compose + post
//
// FIX-2 P0-2: every middleware is mounted PER-ROUTE rather than at the
// sub-router root. The previous `router.use(authMiddleware); router.use(
// requireRole('member')); router.use(workspaceContext)` chain ran on every
// request that reached this router — including sibling-router paths under /v1
// (capabilities, squads, the unauthenticated NATS resolver). Per-route
// mounting matches the pattern in workspaceRoutes and keeps each handler's
// middleware chain explicit + local.

import { Router, type RequestHandler } from 'express';
import { Database, requireHuman, requireRole, requireWorkspaceActive, workspaceContext } from '@nomik/platform';
import type { NotificationController } from './NotificationController';

export function createNotificationRoutes(
  controller: NotificationController,
  authMiddleware: RequestHandler,
  db: Database
): Router {
  const router = Router();
  const member = requireRole(db, 'member');
  // IDENTITY-UNIFICATION.md §3.3 — notifications + digests are per-user. Agents
  // get a structured 403 `agent_forbidden` instead of a silent ownership
  // mismatch deep inside the repo.
  const humanOnly = requireHuman();
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);

  router.get('/notifications', authMiddleware, member, humanOnly, scoped, (req, res) => controller.listInbox(req, res));
  // NOTIFICATION-ENGINE §8 — live inbox stream (SSE over fetch; standard chain so
  // X-Workspace-Id authenticates). Pings the client to refetch when a notification
  // lands, making the inbox live for every user — the poll becomes a fallback.
  // NO `scoped`/workspaceContext: the handler does ZERO GUC-bound DB work (it only
  // uses the in-memory liveHub), and workspaceContext would pin a pooled PG client
  // for the whole SSE lifetime → pool starvation + the leak-reaper destroying the
  // socket every 2 min. `member` (requireRole) already set req.ctx.workspaceId.
  router.get('/notifications/stream', authMiddleware, member, humanOnly, (req, res) => controller.stream(req, res));
  // NOTIFICATION-ENGINE — resolve-from-notification (single-use action token). The
  // service worker POSTs {token, action} + X-Workspace-Id; the standard chain binds
  // req.principal + req.ctx + RLS so the resolve runs exactly like the operator's
  // inline Approve. MUST precede /:id/:action so 'act' isn't parsed as an id.
  router.post('/notifications/act', authMiddleware, member, humanOnly, scoped, (req, res) => controller.act(req, res));
  router.post('/notifications/:id/:action', authMiddleware, member, humanOnly, scoped, (req, res) => controller.setStatus(req, res));
  router.get('/notifications/prefs', authMiddleware, member, humanOnly, scoped, (req, res) => controller.getPrefs(req, res));
  router.put('/notifications/prefs', authMiddleware, member, humanOnly, scoped, (req, res) => controller.putPrefs(req, res));
  // G23 — digest composition fans out agent activity (the digest poster posts
  // into agent channels); pause it when the workspace is killswitch'd.
  router.post('/digests/run', authMiddleware, member, humanOnly, scoped, active, (req, res) => controller.runDigest(req, res));
  // OPERATOR-NOTIFY — the PRODUCER side: an AGENT (notify_operator tool) emits an
  // out-of-band notice to the operator. Deliberately NOT humanOnly (this is the
  // agent's surface) and NOT scoped (the handler does no GUC-bound query — ingestEvent
  // self-wraps RLS). `member` resolves the agent principal + ctx.workspaceId and rejects
  // a token scoped to another workspace, which is the authorization.
  router.post('/notifications/emit', authMiddleware, member, (req, res) => controller.emit(req, res));

  return router;
}
