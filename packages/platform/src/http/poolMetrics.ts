// Shared /metrics/pool endpoint — Prometheus text exposition for every
// connection-pool layer (PG · Redis · NATS reconnect-gate).
//
// One scrape gives ops:
//   • pg_pool_total_count / idle / waiting / active / is_connected
//   • redis_client_reconnects_total{purpose="…"}
//   • redis_client_status{purpose="…",state="ready"|"reconnecting"|…}
//   • redis_client_ms_since_ready{purpose="…"}
//   • nats_connect_gate_in_flight / waiting / max
//
// Format follows the Prometheus text exposition spec (0.0.4) so the standard
// Prometheus scraper, Grafana Agent, Vector, and any OTel collector ingests
// it without translation. Content-Type: text/plain; version=0.0.4; charset=utf-8
//
// Unauthenticated (same reasoning as /health/db) — sizes only, no creds, no
// host info. Designed for scrape by an in-cluster Prometheus.

import type { Application, Request, Response } from 'express';
import type { Database } from '../db/Database';
import { getRedisClientStats } from '../redis/createRedisClient';
import { natsConnectGateStats } from '../messaging/ReconnectGate';

export interface PoolMetricsOptions {
  service: string;
  /** EITHER a Database OR a getter resolved at REQUEST time. The getter form
   *  is preferred when a DI container builds the DB after this mount runs;
   *  see DbHealthOptions.db for the rationale. */
  db?: Database | (() => Database | undefined);
  /** Mount path, default `/metrics/pool`. Override only for collision avoidance. */
  path?: string;
}

/** Escape a label value per Prometheus text format spec — backslash, quote,
 *  newline must be escaped; everything else passes through. */
function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function metricLine(name: string, labels: Record<string, string>, value: number): string {
  const labelStr = Object.entries(labels)
    .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
    .join(',');
  // Prometheus accepts integers + floats; keep integers when possible for
  // smaller payload size and easier eyeballing.
  const printed = Number.isInteger(value) ? String(value) : value.toFixed(6);
  return `${name}{${labelStr}} ${printed}`;
}

export function mountPoolMetrics(app: Application, opts: PoolMetricsOptions): void {
  const path = opts.path ?? '/metrics/pool';
  const resolveDb = typeof opts.db === 'function' ? opts.db : () => opts.db as Database | undefined;
  app.get(path, (_req: Request, res: Response) => {
    const lines: string[] = [];
    const svc = opts.service;

    // ── PG pool ──────────────────────────────────────────────────────────────
    const db = resolveDb();
    if (db) {
      const pg = db.getPoolStats();
      lines.push('# HELP pg_pool_total_count Number of connections in the pg.Pool (idle + active).');
      lines.push('# TYPE pg_pool_total_count gauge');
      lines.push(metricLine('pg_pool_total_count', { service: svc }, pg.totalCount));
      lines.push('# HELP pg_pool_idle_count Number of idle connections in the pg.Pool.');
      lines.push('# TYPE pg_pool_idle_count gauge');
      lines.push(metricLine('pg_pool_idle_count', { service: svc }, pg.idleCount));
      lines.push('# HELP pg_pool_waiting_count Requests queued waiting for a free connection. >0 = back-pressure.');
      lines.push('# TYPE pg_pool_waiting_count gauge');
      lines.push(metricLine('pg_pool_waiting_count', { service: svc }, pg.waitingCount));
      lines.push('# HELP pg_pool_active_connections Connections currently leased out (totalCount - idleCount).');
      lines.push('# TYPE pg_pool_active_connections gauge');
      lines.push(metricLine('pg_pool_active_connections', { service: svc }, pg.activeConnections));
      lines.push('# HELP pg_pool_is_connected 1 if the boot connect probe succeeded and the watchdog still sees a healthy pool.');
      lines.push('# TYPE pg_pool_is_connected gauge');
      lines.push(metricLine('pg_pool_is_connected', { service: svc }, pg.isConnected ? 1 : 0));
    }

    // ── Redis clients ────────────────────────────────────────────────────────
    const redisClients = getRedisClientStats();
    if (redisClients.length > 0) {
      lines.push('# HELP redis_client_reconnects_total Cumulative reconnect events observed since process start.');
      lines.push('# TYPE redis_client_reconnects_total counter');
      for (const c of redisClients) {
        lines.push(metricLine('redis_client_reconnects_total', { service: svc, purpose: c.purpose }, c.reconnects));
      }
      lines.push('# HELP redis_client_ready 1 when the ioredis client status is "ready", 0 otherwise.');
      lines.push('# TYPE redis_client_ready gauge');
      for (const c of redisClients) {
        lines.push(metricLine('redis_client_ready', { service: svc, purpose: c.purpose }, c.status === 'ready' ? 1 : 0));
      }
      lines.push('# HELP redis_client_ms_since_ready Milliseconds since the client last entered "ready". -1 if never ready.');
      lines.push('# TYPE redis_client_ms_since_ready gauge');
      for (const c of redisClients) {
        lines.push(metricLine('redis_client_ms_since_ready', { service: svc, purpose: c.purpose }, c.msSinceReady ?? -1));
      }
    }

    // ── NATS reconnect gate ──────────────────────────────────────────────────
    const gate = natsConnectGateStats();
    lines.push('# HELP nats_connect_gate_in_flight Current concurrent NATS connect() calls in flight in this process.');
    lines.push('# TYPE nats_connect_gate_in_flight gauge');
    lines.push(metricLine('nats_connect_gate_in_flight', { service: svc }, gate.inFlight));
    lines.push('# HELP nats_connect_gate_waiting Callers queued behind the reconnect-gate semaphore.');
    lines.push('# TYPE nats_connect_gate_waiting gauge');
    lines.push(metricLine('nats_connect_gate_waiting', { service: svc }, gate.waiting));
    lines.push('# HELP nats_connect_gate_max Configured maximum concurrent connect() calls (NATS_POOL_REOPEN_CONCURRENCY).');
    lines.push('# TYPE nats_connect_gate_max gauge');
    lines.push(metricLine('nats_connect_gate_max', { service: svc }, gate.max));

    res
      .status(200)
      .set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
      .send(lines.join('\n') + '\n');
  });
}
