// Shared /health/db endpoint — pool stats for every *-api service.
//
// Before this existed, each service's /health was a static `{status:'healthy'}`
// with no signal about pool pressure. The first sign of saturation was a
// user-facing 500 (auth middleware unable to claim a connection). Now any
// external prober (Grafana via prometheus-exporter later — see P5.2 in
// DEPLOY-OPS-IMPLEMENTATION-PLAN.md) can scrape pool counts on a 30s loop
// and alert before users feel it.
//
// Endpoint is unauthenticated for the same reason /health is — pool stats
// are not sensitive (sizes only, no DB host or creds), monitoring is the
// load-bearing use case, and adding auth makes Prometheus scraping awkward.
//
// See docs/deployment/AUDIT-2026-05-29.md §7.7.

import type { Application, Request, Response } from 'express';
import type { Database } from '../db/Database';

export interface DbHealthOptions {
  service: string;
  /** EITHER a Database instance OR a getter resolved at REQUEST time.
   *
   *  Lazy getter form is SOTA when the Database is built by a DI container
   *  that isn't ready at mount time (runtime-api's DependencyContainer
   *  pattern; workspaces-api's inline DB-init inside setupRoutes). Eagerly
   *  passing a Database that's still undefined trapped runtime-api with a
   *  500 on /health/db until 2026-05-30 live verification caught it. */
  db: Database | (() => Database | undefined);
  /** Mount path, default `/health/db`. Override only for collision avoidance. */
  path?: string;
}

export function mountDbHealth(app: Application, opts: DbHealthOptions): void {
  const path = opts.path ?? '/health/db';
  const resolve = typeof opts.db === 'function' ? opts.db : () => opts.db as Database;
  app.get(path, (_req: Request, res: Response) => {
    const db = resolve();
    if (!db) {
      // DB not yet wired (container hasn't built it, or the service is
      // mid-shutdown). Return a 503 instead of a 500 so the prober gets a
      // meaningful "not ready" signal rather than a stack trace.
      res.status(503).json({
        service: opts.service,
        timestamp: new Date().toISOString(),
        pool: null,
        saturated: false,
        ready: false,
      });
      return;
    }
    const stats = db.getPoolStats();
    // saturated = at least one request is queued waiting for a connection.
    // The actual threshold is 0 because any waiter == back-pressure on the
    // hot path; downstream alerting can tune severity by sampling waiting
    // over time.
    const saturated = stats.waitingCount > 0;
    res.status(stats.isConnected ? 200 : 503).json({
      service: opts.service,
      timestamp: new Date().toISOString(),
      pool: stats,
      saturated,
    });
  });
}
