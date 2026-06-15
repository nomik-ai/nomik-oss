// 🌱 Billing/plan lifts — moved OUT of full-reset.sh's bash heredocs INTO the seed.
//
// The HTTP checkout path needs Stripe (503 locally), so plan/tier are set
// directly in SQL, keyed by account email + (for the org floor) org name. All
// statements are idempotent (ON CONFLICT / unconditional UPDATE), so the seed
// can run repeatedly. Connection defaults match docker-compose.yml; override via
// PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE.
//
// DEPLOY HOSTS: when Postgres is a container without a host port (Coolify),
// set SEED_PG_DOCKER=<container> and we exec psql INSIDE it (localhost:5432,
// no -p) instead of a TCP connection — so seed.mjs runs verbatim on staging.
//
// Tables:
//   billing.subscription      (workspace_id, plan_id, status, current_period_end) — per-workspace plan
//   workspace.workspaces      .quota_tier                                          — cached tier column
//   billing.org_subscription  (org_id, plan_id, status, current_period_*)          — the org FLOOR (no RLS)

import { execFileSync } from 'node:child_process'

const PG = {
  host: process.env.PGHOST || 'localhost',
  port: String(process.env.PGPORT || '15432'),
  user: process.env.PGUSER || 'agentworkspace',
  password: process.env.PGPASSWORD || 'postgres',
  database: process.env.PGDATABASE || 'agentworkspace_auth',
}

function psql(sql) {
  const opts = { env: { ...process.env, PGPASSWORD: PG.password }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }
  const container = process.env.SEED_PG_DOCKER
  if (container) {
    // Containerized PG (no host port): exec psql inside it at localhost:5432.
    return execFileSync(
      'docker',
      ['exec', '-i', '-e', `PGPASSWORD=${PG.password}`, container, 'psql', '-h', 'localhost', '-U', PG.user, '-d', PG.database, '-v', 'ON_ERROR_STOP=1', '-tA', '-c', sql],
      opts,
    ).trim()
  }
  return execFileSync(
    'psql',
    ['-h', PG.host, '-p', PG.port, '-U', PG.user, '-d', PG.database, '-v', 'ON_ERROR_STOP=1', '-tA', '-c', sql],
    opts,
  ).trim()
}

/** Lift every workspace owned by `email` to `tier` — subscription row + cached column.
 *  No-op (matches 0 rows) until the account's workspaces exist. */
export function liftAccountTier(email, tier) {
  psql(`
    INSERT INTO billing.subscription (workspace_id, plan_id, status, current_period_end)
      SELECT id, '${tier}', 'active', NOW() + INTERVAL '10 years'
        FROM workspace.workspaces
       WHERE owner_id = (SELECT id FROM auth.users WHERE email = '${email}')
    ON CONFLICT (workspace_id) DO UPDATE
       SET plan_id = '${tier}', status = 'active', current_period_end = NOW() + INTERVAL '10 years';
    UPDATE workspace.workspaces SET quota_tier = '${tier}'
     WHERE owner_id = (SELECT id FROM auth.users WHERE email = '${email}');
  `)
}

/** Set the org plan FLOOR (covers every workspace grouped under it via MAX(ws, org)).
 *  No-op until seed has created + promoted the org. */
export function liftOrgPlan(email, orgName, plan) {
  psql(`
    INSERT INTO billing.org_subscription (org_id, plan_id, status, current_period_start, current_period_end)
      SELECT o.id, '${plan}', 'active', NOW(), NOW() + INTERVAL '10 years'
        FROM identity.organization o
        JOIN identity.principals p ON p.id = o.created_by_principal_id
        JOIN auth.users u ON u.id = p.user_id
       WHERE u.email = '${email}' AND o.name = '${orgName}'
    ON CONFLICT (org_id) DO UPDATE SET plan_id = '${plan}', status = 'active', updated_at = now();
  `)
}

/** Resolve the workspace UUID for (owner email, workspace name), or '' if absent. */
export function resolveWorkspaceId(email, wsName) {
  return psql(`
    SELECT id FROM workspace.workspaces
     WHERE owner_id = (SELECT id FROM auth.users WHERE email = '${email}') AND name = '${wsName}'
     LIMIT 1;
  `)
}
