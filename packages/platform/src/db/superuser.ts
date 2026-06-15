// Cross-tenant discovery via the bootstrap-superuser pg URL. The app role is
// NOSUPERUSER NOBYPASSRLS, so background jobs that enumerate workspaces without
// a request RLS context (digest scheduler, cost subscriber, NATS pusher) read 0
// rows from a no-context query. Those callers reach for this helper to open a
// short-lived privileged connection, run the discovery query, close.
//
// Returns null when SUPERUSER_DATABASE_URL is unset — callers MUST distinguish
// "not configured (quiet skip, legitimate phased rollout)" from "configured but
// 0 rows (nothing to do)". The empty-array case is a real result.

import pg from 'pg';

export async function withSuperuserClient<T>(
  fn: (client: pg.Client) => Promise<T>
): Promise<T | null> {
  const url = process.env.SUPERUSER_DATABASE_URL;
  if (!url) return null;
  const client = new pg.Client({ connectionString: url, statement_timeout: 5000 });
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}
