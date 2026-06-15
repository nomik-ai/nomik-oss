#!/usr/bin/env node
// WS-ISO acceptance bullet #8 — `max_vault_secrets` HTTP-shaped quota.
//
// test:quotas already proves the TIERS map + getEffectiveQuota resolution
// rule. This test goes one layer up: it proves the **route mounts** the
// requireQuota gate on POST /v1/workspaces/:id/secrets, so a workspace at
// its ceiling 429s at N+1 — the exact regression class the gap audit flagged
// ("max_vault_secrets exists in TIERS but no requireQuota call wires it").
//
// The ceiling is seeded via the workspace's `quota_overrides` JSONB, NOT the
// baked free-tier default: the tier numbers are product-tunable (the 2026-06-04
// QA bump set them all effectively-unlimited, which broke the old pinned-to-10
// version of this test), while the override layer is a stable contract — and
// asserting through it also proves the `overrides > TIERS[tier]` resolution
// order end-to-end over HTTP.
//
// Boots ONLY workspaces-api (port 3103) with a known JWT keypair; seeds a
// free-tier workspace (max_vault_secrets=10 override) with an owner member;
// POSTs 10 keys (each must 200), then asserts the 11th POST 429s with the
// quota problem+json envelope. Idempotent UPDATE of an existing key is
// verified to PASS at the ceiling (the gate is upsert-aware).
//
// Usage: pnpm --filter @nomik/platform run test:vault-secret-quota
// Env:   JWT_PRIVATE_KEY (PEM, same keypair workspaces-api was booted with)
//        WORKSPACES_URL (default http://localhost:3103)
//        SUPERUSER_DATABASE_URL (seed/teardown; bypasses RLS)

import pg from 'pg';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';

const WORKSPACES = process.env.WORKSPACES_URL || 'http://localhost:3103';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://agentworkspace:postgres@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || '15432'}/${process.env.CONSOLIDATED_DB || 'agentworkspace_auth'}`;
const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;

if (!PRIVATE_KEY) {
  console.error('JWT_PRIVATE_KEY env required (same keypair workspaces-api was booted with)');
  process.exit(2);
}

const WS = randomUUID();
const EMAIL = `vault-quota-${process.pid}@test.local`;
// Seeded as a per-workspace override (quota_overrides JSONB) so the test is
// independent of the product-tunable TIERS numbers — overrides win the
// getEffectiveQuota resolution regardless of what the tier defaults say.
const VAULT_CEILING = 10;

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

function mintToken(user) {
  return jwt.sign(
    { userId: user.id, email: user.email, displayName: user.email, isEmailVerified: true, isActive: true, sessionId: user.id },
    PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' }
  );
}

async function http(method, path, token, body) {
  const headers = { 'Content-Type': 'application/json', 'X-Workspace-Id': WS };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${WORKSPACES}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Clean prior leftovers.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL]);

  // Seed: one user + one principal + one free-tier workspace + owner membership.
  const user = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Vault Quota','x') RETURNING id`,
    [EMAIL]
  )).rows[0];
  user.email = EMAIL;
  const principalId = (await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     VALUES ('human', $1, 'Vault Quota')
     ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
     RETURNING id`,
    [user.id]
  )).rows[0].id;
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id, quota_tier, quota_overrides)
     VALUES ($1,'vault-quota-test',$2,'free',$3::jsonb)`,
    [WS, user.id, JSON.stringify({ max_vault_secrets: VAULT_CEILING })]
  );
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1,$2,'owner')`,
    [WS, principalId]
  );

  const token = mintToken(user);

  // Drive POST /secrets up to (but not at) the ceiling — each must 200.
  for (let i = 1; i <= VAULT_CEILING; i++) {
    const r = await http('POST', `/v1/workspaces/${WS}/secrets`, token, {
      key: `K${i}_${WS.slice(0, 8)}`,
      value: `value-${i}`,
    });
    if (r.status !== 200) {
      check(`POST secret #${i} → 200`, false, `got ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
      break;
    }
  }
  check(`POST secrets 1..${VAULT_CEILING} (under ceiling) → 200`, failures === 0);

  // The (N+1)th POST must 429 with the quota envelope.
  const overflow = await http('POST', `/v1/workspaces/${WS}/secrets`, token, {
    key: `OVERFLOW_${WS.slice(0, 8)}`,
    value: 'should-be-blocked',
  });
  check(
    `POST secret #${VAULT_CEILING + 1} (override ceiling) → 429 (got ${overflow.status})`,
    overflow.status === 429,
    overflow.status === 200 ? 'REGRESSION: quota gate not mounted on /secrets' : ''
  );
  check(
    'quota response identifies the dimension as max_vault_secrets',
    overflow.body?.dimension === 'max_vault_secrets',
    JSON.stringify(overflow.body).slice(0, 200)
  );
  check(
    `quota response advertises tier=free + limit=${VAULT_CEILING}`,
    overflow.body?.tier === 'free' && overflow.body?.limit === VAULT_CEILING
  );

  // The blocked write must NOT have leaked into the table.
  const pgCount = await su.query(
    `SELECT count(*)::int n FROM workspace.vault_secrets WHERE workspace_id = $1`, [WS]
  );
  check(
    `PG state: vault_secrets stayed at ${VAULT_CEILING} rows (gate ran BEFORE controller)`,
    pgCount.rows[0].n === VAULT_CEILING
  );

  // Upsert-aware path: rotating an EXISTING key at the ceiling must succeed.
  // (countSecrets subtracts 1 when the body's key already exists, so a tier-
  // locked workspace can still rotate credentials.)
  const rotate = await http('POST', `/v1/workspaces/${WS}/secrets`, token, {
    key: `K1_${WS.slice(0, 8)}`,
    value: 'rotated-value',
  });
  check(
    `POST existing-key at ceiling (rotation) → 200 (got ${rotate.status})`,
    rotate.status === 200,
    rotate.status === 429 ? 'REGRESSION: upsert-aware gate blocked an in-place rotation' : ''
  );

  // Teardown.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(`DELETE FROM auth.users WHERE id = $1`, [user.id]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ vault-secret quota FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ vault-secret quota holds: override ceiling 429s at N+1, rotation at ceiling still 200');
}

main().catch((e) => {
  console.error('vault-secret-quota-test error:', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
