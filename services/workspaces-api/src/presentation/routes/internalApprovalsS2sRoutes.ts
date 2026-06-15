// 🔴 PRESENTATION — runtime-api → workspaces-api approval reads (NDB-0 KV→PG drain).
//
// The SOP sweeper's remind/escalate nudges run in runtime-api but the pending approvals now
// live HERE (workspace.action_approval). One read, pinned to caller `runtime-api`. The repo
// read runs under runInWorkspace so FORCE RLS admits it (an s2s connection carries no inbound
// workspace context). Canonical records — intendedApproverPrincipalId is first-class since
// migration 205, so the sweeper's legacy raw-KV side-read dies with the shadow bucket.
//
// requireServiceAuth is mounted PER-ROUTE (FIX-2 P0-2 doctrine) — this router shares the
// /v1/internal/_s2s base with the accounts-api-pinned erase router, and a router-level
// auth pin here would 401 the OTHER service's requests passing through.

import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { requireServiceAuth, ApiResponse, APPROVAL_STATUSES, type Database, type Logger, type ServiceAuthedRequest } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';
import { ActionApprovalRepository } from '../../modules/approvals/ActionApprovalRepository';

const workspaceIdParam = z.string().uuid();

// SECURITY — bind the requested workspace to the s2s token.
//
// Authorization on these routes is a FLEET-SHARED s2s token (any backend that holds the
// SERVICE_S2S private key can mint `sub=runtime-api`). The workspaceId arrives in the
// query/body, so without binding it a compromised backend could read/backfill approvals
// for ANY workspace. Two fences:
//   1. (primary, ALREADY in place) every read/write runs under db.runInWorkspace({workspaceId})
//      → FORCE RLS admits only that workspace's rows even with a spoofed id, now that the app
//      role is least-privilege (D50 + the fail-closed assertLeastPrivilege in Database.ts).
//   2. (this helper) the token carries a `workspaceId` claim (the MintServiceTokenOptions.claims
//      surface — the same per-job binding WS5 voice + sandbox session tokens use); the requested
//      workspaceId MUST equal it, else 403.
//
// Both fences are LIVE: runtime-api's SopSweeperService.fetchPgPending now mints a per-workspace
// token (`createS2sFetch`'s third-arg `{ claims: { workspaceId } }`) for each workspace it sweeps,
// so fence #2 actively bounds a leaked fleet key — a spoofed query param can no longer read another
// tenant's pending list. The `claimed.length === 0` branch below stays a graceful pass for the rare
// claimless caller (e.g. a future cross-workspace operator read), relying on fence #1 alone.
function claimWorkspaceMismatch(req: Request, requestedWorkspaceId: string): boolean {
  const claimed = (req as ServiceAuthedRequest).servicePrincipal?.claims?.workspaceId;
  if (typeof claimed !== 'string' || claimed.length === 0) return false; // no claim → fence #1 only
  return claimed !== requestedWorkspaceId;
}

// NDB-0 backfill — the legacy KV on-disk shape, validated loosely (rows are
// pre-cutover writer output; malformed rows are skipped, not fatal). Status is
// pinned to the canonical enum so a corrupt row can't invent a state.
const KvBackfillRowSchema = z
  .object({
    id: z.string().min(3),
    status: z.enum(APPROVAL_STATUSES),
    createdAt: z.string(),
    requesterId: z.string().min(1),
    typedAction: z.record(z.string(), z.unknown()).optional(),
    riskCategory: z.string().optional(),
    gateLevel: z.string().optional(),
    evidence: z.record(z.string(), z.unknown()).optional(),
    expiresAt: z.string(),
    channelId: z.string().optional(),
    threadId: z.string().optional(),
    messageId: z.string().optional(),
    idempotencyKey: z.string().optional(),
    approverId: z.string().optional(),
    decidedAt: z.string().optional(),
    cancelledAt: z.string().optional(),
    cancelReason: z.string().optional(),
    audit: z.array(z.record(z.string(), z.unknown())).optional(),
    hire: z.record(z.string(), z.unknown()).optional(),
    intendedApproverPrincipalId: z.string().optional(),
  })
  .passthrough();

export function createInternalApprovalsS2sRoutes(db: Database, logger: Logger): Router {
  const router = Router();

  // GET /approvals/pending?workspaceId=<uuid> — the sweeper's pending snapshot.
  router.get(
    '/approvals/pending',
    requireServiceAuth('runtime-api'),
    async (req: Request, res: Response): Promise<void> => {
      const requestId = uuidv4();
      const parse = workspaceIdParam.safeParse(String(req.query.workspaceId || ''));
      if (!parse.success) {
        res.status(400).json(ApiResponse.validationProblem('workspaceId (uuid) query param required', req.originalUrl,
          [{ field: 'workspaceId', message: 'must be a UUID', code: 'INVALID_VALUE' }], requestId));
        return;
      }
      const workspaceId = parse.data;
      if (claimWorkspaceMismatch(req, workspaceId)) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(403).json(ApiResponse.forbiddenProblem(
          'workspaceId does not match the service token claim', req.originalUrl, requestId));
        return;
      }
      try {
        const repo = new ActionApprovalRepository(db);
        const approvals = await db.runInWorkspace({ workspaceId }, () => repo.listPending());
        res.json(ApiResponse.success({ approvals }, requestId));
      } catch (err: any) {
        logger.error('s2s approvals/pending failed', { workspaceId, error: err?.message, requestId });
        res.status(500).json(ApiResponse.internalServerProblem('Failed to list pending approvals', req.originalUrl, requestId));
      }
    },
  );

  // POST /approvals/backfill — one-shot per-workspace KV→PG backfill (cutover step 5).
  // runtime-api scans the legacy AGENT_APPROVALS bucket at workspace open (the per-account
  // NATS creds live there) and ships the rows here; this upserts them PRESERVING id, status,
  // audit and timestamps — repo.create can't (pending-only), so this is a raw mapped INSERT.
  // Blanket ON CONFLICT DO NOTHING (not just the PK): a shadow row sharing an idempotencyKey
  // with a live PG row would otherwise trip the 157 partial-unique mid-loop. backend stays
  // 'kv' — honest provenance for migrated rows. Idempotent: re-runs no-op.
  router.post(
    '/approvals/backfill',
    requireServiceAuth('runtime-api'),
    async (req: Request, res: Response): Promise<void> => {
      const requestId = uuidv4();
      const parsed = z
        .object({ workspaceId: workspaceIdParam, rows: z.array(z.unknown()).max(500) })
        .strict()
        .safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json(ApiResponse.validationProblem('Invalid backfill body', req.originalUrl,
          [{ field: 'body', message: parsed.error.message, code: 'INVALID_VALUE' }], requestId));
        return;
      }
      const { workspaceId, rows } = parsed.data;
      if (claimWorkspaceMismatch(req, workspaceId)) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(403).json(ApiResponse.forbiddenProblem(
          'workspaceId does not match the service token claim', req.originalUrl, requestId));
        return;
      }
      let inserted = 0;
      let skipped = 0;
      try {
        await db.runInWorkspace({ workspaceId }, async () => {
          for (const raw of rows) {
            const row = KvBackfillRowSchema.safeParse(raw);
            if (!row.success) { skipped++; continue; }
            const r = row.data;
            const action = r.typedAction ?? { kind: 'adhoc', summary: String((r.evidence as any)?.summary ?? r.id) };
            const result = await db.query(
              `INSERT INTO workspace.action_approval
                 (id, workspace_id, requester_id, action, risk_category, gate_level, evidence,
                  channel_id, thread_id, message_id, status, approver_id, decided_at,
                  cancelled_at, cancel_reason, expires_at, idempotency_key, backend,
                  intended_approver_principal_id, hire, audit, created_at)
               VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'kv',$18,$19::jsonb,$20::jsonb,$21)
               ON CONFLICT DO NOTHING`,
              [
                r.id, workspaceId, r.requesterId, JSON.stringify(action),
                r.riskCategory ?? 'outbound', r.gateLevel ?? 'approval',
                JSON.stringify(r.evidence ?? { summary: r.id }),
                r.channelId ?? null, r.threadId ?? null, r.messageId ?? null,
                r.status, r.approverId ?? null, r.decidedAt ?? null,
                r.cancelledAt ?? null, r.cancelReason ?? null, r.expiresAt,
                r.idempotencyKey ?? null,
                r.intendedApproverPrincipalId ?? null,
                r.hire ? JSON.stringify(r.hire) : null,
                JSON.stringify(Array.isArray(r.audit) ? r.audit : []),
                r.createdAt,
              ],
            );
            if (result.rowCount && result.rowCount > 0) inserted++;
          }
        });
        logger.info('s2s approvals/backfill complete', { workspaceId, received: rows.length, inserted, skipped, requestId });
        res.json(ApiResponse.success({ inserted, skipped, received: rows.length }, requestId));
      } catch (err: any) {
        logger.error('s2s approvals/backfill failed', { workspaceId, error: err?.message, requestId });
        res.status(500).json(ApiResponse.internalServerProblem('Backfill failed', req.originalUrl, requestId));
      }
    },
  );

  return router;
}
