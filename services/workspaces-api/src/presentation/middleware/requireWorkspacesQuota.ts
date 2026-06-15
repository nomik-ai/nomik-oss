// 🔴 PRESENTATION LAYER - WS9 C2: per-principal `max_workspaces` gate for
// POST /v1/workspaces.
//
// The shared platform `requireQuota` is workspace-scoped (reads quota_tier from
// the active workspace). For the workspace CREATE path there IS no active
// workspace yet — the gate has to count the PRINCIPAL's currently-owned
// workspaces and resolve a ceiling from the highest tier across those
// workspaces' subscriptions. That keeps the multi-subscription model coherent:
//
//   - First workspace ever     → 0 owned, no subs, default tier=free → 1 allowed.
//   - 2nd workspace on Free    → 1 owned, free ceiling=1 → 402.
//   - 2nd workspace on Pro     → 1 owned, pro ceiling=5  → allowed.
//   - 3rd, etc.                → resolves the BEST tier across the principal's
//                                 existing subscriptions; if any one is pro, the
//                                 principal gets pro's max_workspaces ceiling.
//
// 402 plan-limit (billing-driven, same semantics as max_agents / max_seats).
//
// FORCEd RLS note: workspace.workspaces is FORCEd RLS. We count a principal's owned NON-personal
// workspaces by joining workspace_members → workspaces under the request's bound app.current_principal
// (principalContext sets it before this middleware runs); workspaces_select admits exactly the rows the
// principal is a member of, so the JOIN is correct without a workspace context, and the kind<>'personal'
// filter excludes their auto-provisioned private space from the max_workspaces ceiling (next-UX P1).

import type { RequestHandler } from 'express';
import { Database, TIERS, createLogger, type TierName, type AuthzRequest } from '@nomik/platform';

const logger = createLogger({ service: 'workspaces-api' }).child({ component: 'requireWorkspacesQuota' });

export function requireWorkspacesQuota(db: Database): RequestHandler {
  return async (req, res, next) => {
    const areq = req as AuthzRequest;
    const principalId = areq.principal?.id;
    if (!principalId) {
      // principalContext upstream should have rejected this — defensive 401.
      res.status(401).type('application/problem+json').json({
        type: 'https://api.nomik.ai/problems/authentication-required',
        title: 'Authentication required',
        status: 401,
        instance: req.path,
      });
      return;
    }
    try {
      // Count workspaces this principal OWNS (role='owner'). Members on
      // workspaces they don't own are not counted against their `max_workspaces`.
      // next-UX P1: a member's auto-provisioned PERSONAL space must NOT consume their
      // one paid team-workspace allowance, so exclude kind='personal'. The JOIN to
      // workspace.workspaces (FORCE RLS) is admitted by workspaces_select under the
      // request's bound app.current_principal (the principal IS a member of the rows
      // counted) — the same ambient principal context the members read already relies on.
      const countRow = await db.query<{ n: string }>(
        // is_archived = false: a SOFT-ARCHIVED workspace (D49 deletion keeps the row + the owner
        // membership) must NOT keep consuming the principal's max_workspaces allowance — else a user
        // who archives a workspace stays blocked from creating a replacement (DEEP-AUDIT §re-verify P1-5).
        `SELECT count(*)::text AS n
           FROM workspace.workspace_members m
           JOIN workspace.workspaces w ON w.id = m.workspace_id AND w.kind <> 'personal' AND w.is_archived = false
           WHERE m.principal_id = $1 AND m.role = 'owner'`,
        [principalId]
      );
      const current = parseInt(countRow.rows[0]?.n ?? '0', 10);

      // Resolve the BEST tier across the principal's owned workspaces. If they
      // have ANY pro/enterprise subscription, that wins. LEFT JOIN so workspaces
      // without a subscription row default to 'free' in the rollup.
      const tierRow = await db.query<{ best_tier: TierName | null }>(
        `SELECT
           CASE
             WHEN bool_or(s.plan_id = 'enterprise') THEN 'enterprise'
             WHEN bool_or(s.plan_id = 'pro')        THEN 'pro'
             ELSE 'free'
           END AS best_tier
         FROM workspace.workspace_members m
         JOIN workspace.workspaces w ON w.id = m.workspace_id AND w.kind <> 'personal' AND w.is_archived = false
         LEFT JOIN billing.subscription s ON s.workspace_id = m.workspace_id
         WHERE m.principal_id = $1 AND m.role = 'owner'`,
        [principalId]
      );
      const bestTier: TierName = (tierRow.rows[0]?.best_tier as TierName) ?? 'free';
      const ceiling = TIERS[bestTier].max_workspaces;

      // Unlimited tier — pass through.
      if (typeof ceiling !== 'number') return next();

      res.setHeader('X-Quota-Dimension', 'max_workspaces');
      res.setHeader('X-Quota-Limit', String(ceiling));
      res.setHeader('X-Quota-Used', String(current));
      if (current >= ceiling) {
        res.status(402).type('application/problem+json').json({
          type: 'https://api.nomik.ai/problems/plan-limit',
          title: 'Plan limit reached',
          status: 402,
          detail: `Principal at ${bestTier}-tier limit: max_workspaces=${current}/${ceiling}.`,
          instance: req.path,
          dimension: 'max_workspaces',
          tier: bestTier,
          limit: ceiling,
          used: current,
        });
        return;
      }
      next();
    } catch (err) {
      // Silent catches make this gate undebuggable; surface the error to the
      // service log so quota regressions are visible (the response stays
      // problem+json with no internal detail leaked to callers).
      logger.error('quota.check.failed', {
        principalId,
        path: req.path,
        err: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
      res.status(500).type('application/problem+json').json({
        type: 'https://api.nomik.ai/problems/quota-check-failed',
        title: 'Quota check failed',
        status: 500,
        instance: req.path,
      });
    }
  };
}
