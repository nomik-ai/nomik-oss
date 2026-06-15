// WS-ISO G23 — workspace kill-switch enforcement (the second half of "per-workspace
// quotas/rate-limit + agent kill-switch"). A small middleware that 423-Locks any route
// initiating agent activity when the active workspace is paused. Owner-only set/clear
// lives in workspaces-api; this is the read-side gate every service hangs on its agent-
// initiating routes (agents-api start, runtime-api session-create, future workflow
// triggers). Read runs on the request's RLS-scoped connection so it can ONLY see the
// active workspace's row — no chance of cross-tenant leak.

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { LRUCache } from 'lru-cache';
import type { Database } from '../db/Database';
import type { AuthzRequest } from '../authz';
import { ApiResponse } from '../http/ApiResponse';
import { ERROR_CODES } from '../http/ErrorCodes';

export interface KillswitchInfo {
  paused: boolean;
  pausedAt: string | null;
  reason: string | null;
}

// Killswitch state changes on owner-only set/clear (very rare). A 30s TTL is
// short enough that toggling propagates in ~half a minute fleet-wide, but
// eliminates a PG RT on every session-create / agent start/stop / kill-switch-
// gated route. Cache only the resolved value (not null) so a missing row keeps
// hitting PG until the migration backfills it.
const KILLSWITCH_CACHE_TTL_MS = 30_000;
const killswitchCache = new LRUCache<string, KillswitchInfo>({
  max: 10_000,
  ttl: KILLSWITCH_CACHE_TTL_MS,
});

/** Drop the cached killswitch entry. Wire to the owner's set/clear flow so a
 *  pause/resume takes effect immediately for the local process. */
export function invalidateKillswitchCache(workspaceId: string): void {
  killswitchCache.delete(workspaceId.toLowerCase());
}

/**
 * Wire fleet-wide killswitch invalidation. Each *-api process calls this once
 * at boot alongside `bindAuthzInvalidateListener`. The `kind === 'killswitch'`
 * payload published by PostgresKillswitchRepository (any process) triggers
 * a local cache drop here — so a workspace pause/unpause propagates to other
 * processes in <10ms PG-NOTIFY latency rather than 30s TTL.
 */
export async function bindKillswitchInvalidateListener(db: {
  subscribeAuthzInvalidate(cb: (kind: string, payload: any) => void): Promise<void>;
}): Promise<void> {
  await db.subscribeAuthzInvalidate((kind, payload) => {
    if (kind === 'killswitch' && typeof payload?.workspaceId === 'string') {
      invalidateKillswitchCache(payload.workspaceId);
    }
  });
}

// Look up the active workspace's kill-switch row. Returns null when the row
// doesn't exist (caller decides 400-or-pass). Explicit `WHERE id = $1` —
// defense-in-depth on top of the FORCEd workspaces_select RLS policy so a
// boot-path or background-job caller without an RLS context can't 423 the
// wrong tenant or fail-open the paused one.
export async function getKillswitch(db: Database, workspaceId: string): Promise<KillswitchInfo | null> {
  const key = workspaceId.toLowerCase();
  const cached = killswitchCache.get(key);
  if (cached) return cached;
  const r = await db.query<{
    killswitch_at: Date | null;
    killswitch_reason: string | null;
  }>(
    `SELECT killswitch_at, killswitch_reason FROM workspace.workspaces WHERE id = $1`,
    [workspaceId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const info: KillswitchInfo = {
    paused: row.killswitch_at !== null,
    pausedAt: row.killswitch_at ? row.killswitch_at.toISOString() : null,
    reason: row.killswitch_reason
  };
  killswitchCache.set(key, info);
  return info;
}

// Reject the request with 423 Locked when the active workspace's kill-switch is on.
// Must run AFTER workspaceContext (req.ctx.workspaceId is the lookup key); a missing
// context is a pass-through (an upstream gate would have rejected already).
export function requireWorkspaceActive(db: Database): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const areq = req as AuthzRequest;
    const workspaceId = areq.ctx?.workspaceId;
    if (!workspaceId) return next();
    try {
      const sw = await getKillswitch(db, workspaceId);
      if (!sw || !sw.paused) return next();
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(423).json(
        ApiResponse.problemDetails(
          'workspace-killswitch',
          'Workspace Paused',
          423,
          `Workspace is paused${sw.reason ? `: ${sw.reason}` : ''}`,
          req.path,
          { code: ERROR_CODES.WORKSPACE_INACTIVE }
        )
      );
    } catch {
      // If the check itself fails, fail-open is unsafe (defeats the purpose). 503.
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(503).json(
        ApiResponse.problemDetails(
          'killswitch-check-failed',
          'Service Unavailable',
          503,
          'Could not verify workspace state',
          req.path,
          {}
        )
      );
    }
  };
}
