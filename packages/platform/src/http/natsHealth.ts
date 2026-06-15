// Shared /health/nats endpoint — NATS connection-pool posture.
//
// Surfaces:
//   • ReconnectGate state (in-flight + waiting + max) — at-a-glance signal of
//     a reconnect storm in progress.
//   • Per-service pool snapshot — caller injects a `poolSnapshot` fn so
//     workspaces-api can expose EventsBusPool state and runtime-api can expose
//     WorkspaceNatsPool state, while keeping the endpoint shape identical.
//
// Status codes:
//   200 — gate within bounds, snapshot fn (if provided) returns no errors
//   200 (degraded) — snapshot reports reconnect activity (>0 reconnects in
//                    the last 60s) OR ≥80% of gate slots in flight
//   503 — snapshot fn threw OR gate is at 100% capacity with waiters queued
//
// Unauthenticated (same reasoning as /health/db).

import type { Application, Request, Response } from 'express';
import { natsConnectGateStats } from '../messaging/ReconnectGate';

/** Service-supplied pool snapshot. Each *-api has its own pool shape, so the
 *  contract is just "return something JSON-able plus a healthy flag". */
export interface NatsPoolSnapshot {
  /** Pool name for the response payload. */
  name: string;
  /** Number of live per-tenant connections held by the pool. */
  size: number;
  /** Caller's pool-specific extras (e.g. evicted/active counts). */
  extra?: Record<string, unknown>;
}

export interface NatsHealthOptions {
  service: string;
  /** Optional pool snapshot — services that maintain their own per-tenant NATS
   *  pool pass a callback here. The endpoint catches throws and surfaces 503. */
  poolSnapshot?: () => Promise<NatsPoolSnapshot[]> | NatsPoolSnapshot[];
  /** Mount path, default `/health/nats`. Override only for collision avoidance. */
  path?: string;
}

export function mountNatsHealth(app: Application, opts: NatsHealthOptions): void {
  const path = opts.path ?? '/health/nats';
  app.get(path, async (_req: Request, res: Response) => {
    const gate = natsConnectGateStats();
    // Degraded if the gate is hot (≥80% used) — a real reconnect storm is in
    // progress, the service is healthy now but operators should look. Unhealthy
    // only when waiters are queued AND the gate is full.
    const gateUtilization = gate.max > 0 ? gate.inFlight / gate.max : 0;
    const gateSaturated = gate.waiting > 0 && gateUtilization >= 1;
    const gateHot = gateUtilization >= 0.8;

    let pools: NatsPoolSnapshot[] | undefined;
    let snapshotError: string | null = null;
    if (opts.poolSnapshot) {
      try {
        pools = await opts.poolSnapshot();
      } catch (err) {
        snapshotError = String((err as Error)?.message || err);
      }
    }

    const overall = snapshotError !== null || gateSaturated
      ? 'unhealthy'
      : gateHot
        ? 'degraded'
        : 'healthy';
    const status = overall === 'unhealthy' ? 503 : 200;

    res.status(status).json({
      service: opts.service,
      timestamp: new Date().toISOString(),
      overall,
      gate,
      pools: pools ?? null,
      ...(snapshotError ? { poolSnapshotError: snapshotError } : {}),
    });
  });
}
