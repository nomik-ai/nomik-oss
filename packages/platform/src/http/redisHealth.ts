// Shared /health/redis endpoint — per-purpose Redis client posture.
//
// Operators currently have no way to see Redis state without hitting an auth
// path that triggers a denylist GET. This endpoint surfaces every Redis socket
// the @nomik/platform factory registered (denylist, oauth-nonce,
// email-idempotency, cost-cap, backoffice-denylist) so a Grafana/Prometheus
// probe can alert on Redis health BEFORE users feel it.
//
// Status codes:
//   200 — every registered client is 'ready' OR no clients registered (service
//         doesn't use Redis)
//   200 (degraded) — at least one client is ready but ≥1 is not
//   503 — every registered client is in a non-ready state (Redis fully down)
//
// Unauthenticated for the same reason /health/db is: monitoring is the
// load-bearing use case, the payload exposes no secrets (purpose tags + status
// strings + reconnect counts), and probing should not require credentials.
//
// Pairs with /metrics/pool (Prometheus surface) — operators prefer
// `/health/redis` for human inspection + `/metrics/pool` for Prometheus.

import type { Application, Request, Response } from 'express';
import { getRedisClientStats, type RedisClientSnapshot } from '../redis/createRedisClient';

export interface RedisHealthOptions {
  service: string;
  /** Mount path, default `/health/redis`. Override only for collision avoidance. */
  path?: string;
}

type Overall = 'healthy' | 'degraded' | 'unhealthy' | 'no-clients';

function classify(snapshots: RedisClientSnapshot[]): Overall {
  if (snapshots.length === 0) return 'no-clients';
  const ready = snapshots.filter((s) => s.status === 'ready').length;
  if (ready === snapshots.length) return 'healthy';
  if (ready === 0) return 'unhealthy';
  return 'degraded';
}

export function mountRedisHealth(app: Application, opts: RedisHealthOptions): void {
  const path = opts.path ?? '/health/redis';
  app.get(path, (_req: Request, res: Response) => {
    const clients = getRedisClientStats();
    const overall = classify(clients);
    // 503 only when EVERY client is non-ready. A degraded state (some clients
    // ready, some not) returns 200 — the service is still partially serving
    // and downstream prober can read the JSON to decide severity.
    const status = overall === 'unhealthy' ? 503 : 200;
    res.status(status).json({
      service: opts.service,
      timestamp: new Date().toISOString(),
      overall,
      clients,
    });
  });
}
