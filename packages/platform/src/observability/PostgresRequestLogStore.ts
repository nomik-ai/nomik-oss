// 🟡 INFRASTRUCTURE — Postgres-backed RequestLogStore (D-BO-28 / P1.8).
//
// Drop-in store for the `requestLogger({ store })` hook. Writes one row per
// completed HTTP request to `platform.request_log` in the calling service's
// own database. The schema lands via per-service migrations (e.g.
// accounts-api/013, backoffice-api/007). Roles requiring INSERT are granted
// in the same migrations.
//
// Fire-and-forget: `enqueue()` returns synchronously and lets the underlying
// promise resolve on its own. INSERT failures are warn-logged (so a downstream
// outage is visible) but never raised back to the response handler — failing
// to record an access-log row must not break the user's request.
//
// Spec: docs/specs/BACKOFFICE.md §5.9.7 + D-BO-28.

import type { Database } from '../db/Database';
import type { Logger } from './logger';
import type { RequestLogRow, RequestLogStore } from './middleware';

const INSERT_SQL = `
  INSERT INTO platform.request_log
    (request_id, service, route, method, status, duration_ms,
     principal_id, principal_type, ip_address)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
`;

export class PostgresRequestLogStore implements RequestLogStore {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
  ) {}

  enqueue(row: RequestLogRow): void {
    this.db
      .query(INSERT_SQL, [
        row.requestId,
        row.service,
        row.route ?? null,
        row.method,
        row.status,
        row.durationMs,
        row.principalId ?? null,
        row.principalType ?? null,
        row.ipAddress,
      ])
      .then(() => undefined)
      .catch((err: unknown) => {
        // One warn per failed insert — the stdout `http.request` line still
        // captured the event, so the trace isn't lost; only the queryable
        // row is. Operators see this in logs without it affecting users.
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn('request_log.insert_failed', { err: msg });
      });
  }
}
