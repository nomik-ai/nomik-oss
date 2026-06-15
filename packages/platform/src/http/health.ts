// Shared canonical /health builder + mounter for every *-api service.
//
// Before this, each service hand-rolled a different /health body — 5 distinct
// shapes, all leaking `version`/`timestamp` (some `uptime`/`architecture`/`stats`)
// to unauthenticated callers. This is the ONE shape:
//
//   { status: 'healthy'|'degraded'|'unhealthy', service, checks: {db: 'healthy', ...} }
//
// No version/timestamp/uptime/architecture/stats. Deep probes stay on the
// dedicated /health/db · /health/redis · /health/nats · /metrics/pool mounts.
// See docs/specs/SERVICE-ARCHITECTURE-CANONICAL.md §10.

import type { Application, Request, Response } from 'express';

export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy';

export interface HealthBody {
  status: HealthStatus;
  service: string;
  checks: Record<string, 'healthy' | 'unhealthy'>;
}

/**
 * Pure builder for the canonical /health body. Derives overall status from the
 * checks map (all true → 'healthy'; any false → 'degraded') unless an explicit
 * `overrideStatus` is supplied. Never reads time/version/env — keep it leak-free.
 */
export function buildHealth(
  service: string,
  checks: Record<string, boolean>,
  overrideStatus?: HealthStatus,
): HealthBody {
  const normalized: Record<string, 'healthy' | 'unhealthy'> = {};
  let allHealthy = true;
  for (const [name, ok] of Object.entries(checks)) {
    normalized[name] = ok ? 'healthy' : 'unhealthy';
    if (!ok) allHealthy = false;
  }
  return {
    status: overrideStatus ?? (allHealthy ? 'healthy' : 'degraded'),
    service,
    checks: normalized,
  };
}

export interface HealthOptions {
  service: string;
  /** Resolves the per-dependency liveness map at REQUEST time (lazy — works
   *  with DI containers not ready at mount time). */
  checks: () => Promise<Record<string, boolean>> | Record<string, boolean>;
  /** Mount path, default `/health`. */
  path?: string;
}

/**
 * Mounts `GET /health` returning the canonical body. 200 when status is
 * 'healthy', else 503. If the checks resolver throws, returns 503/'unhealthy'
 * rather than a 500 stack trace — a meaningful "not ready" signal for probers.
 */
export function mountHealth(app: Application, opts: HealthOptions): void {
  const path = opts.path ?? '/health';
  app.get(path, async (_req: Request, res: Response) => {
    let checks: Record<string, boolean>;
    try {
      checks = await opts.checks();
    } catch {
      res.status(503).json(buildHealth(opts.service, {}, 'unhealthy'));
      return;
    }
    const body = buildHealth(opts.service, checks);
    res.status(body.status === 'healthy' ? 200 : 503).json(body);
  });
}
