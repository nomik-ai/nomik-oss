#!/usr/bin/env node
// Workspace-create bootstrap — END-TO-END HTTP gate.
//
// The sessionType=oracle bug (commit c00877d) shipped because every existing
// test seeded workspaces via direct SQL, bypassing CreateWorkspaceUseCase and
// its three side-effects (Oracle seed, #general, Nomik auto-start). This test
// closes that gap: it issues a real `POST /v1/workspaces` against the running
// workspaces-api and asserts every synchronous bootstrap row a fresh workspace
// is supposed to produce.
//
// Asserts:
//   1) HTTP 201 + workspace.id in the response body
//   2) workspace.workspaces row created with nats_account_jwt / public_key /
//      seed_ciphertext all populated (PR4 P3 — every workspace is a NATS account)
//   3) workspace.workspace_members has the owner row with context_prefs JSONB
//      seeded from principal default (D45)
//   4) agent.agents has the Oracle seeded (role='oracle', engine='claude',
//      model='claude-sonnet-4-6', status='active', persona.alwaysOn=true)
//      — exactly one per workspace
//   5) identity.principals mirror row for the Oracle (type='agent')
//   6) workspace.oracle_quota row seeded by the AFTER INSERT trigger with
//      free-tier defaults (soft_cap=1M, hard_cap=2M, tokens_used=0)
//   7) (opt-in via EXPECT_ORACLE_AUTOSTART=1) the fire-and-forget Nomik
//      auto-start completes: agents-api → runtime-api wrote a
//      runtime_session_id on the Oracle row within 60s. Requires the full
//      stack (agents-api + runtime-api + Docker + NOMIK_ORACLE_ANTHROPIC_KEY).
//
// What this test does NOT cover (out of scope; covered by other gates):
//   - sessionType plumbing — oracle-sessiontype-plumbing-test.mjs (source grep)
//   - Nomik uniqueness floor — oracle-backfill-test.mjs covers 23505
//   - #general NATS KV write — chat-meta surface, not pg-readable
//   - NATS account JWT push into the broker resolver — broker-dependent
//
// Usage: pnpm --filter @nomik/platform run test:workspace-create-bootstrap
// Env:   JWT_PRIVATE_KEY        (PEM, same keypair workspaces-api was booted with)
//        WORKSPACES_URL         (default http://localhost:3103)
//        SUPERUSER_DATABASE_URL (seed/teardown; bypasses RLS)

import pg from 'pg';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';

const WORKSPACES = process.env.WORKSPACES_URL || 'http://localhost:3103';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://agentworkspace:postgres@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || '15432'}/${process.env.CONSOLIDATED_DB || 'agentworkspace_auth'}`;
const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;

if (!PRIVATE_KEY) {
  console.error('JWT_PRIVATE_KEY env required (same keypair workspaces-api was booted with — see scripts/setup/gen-jwt-keys.sh output)');
  process.exit(2);
}

const EMAIL = `ws-bootstrap-${process.pid}@test.local`;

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
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${WORKSPACES}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Pre-clean any prior leftover from a crashed previous run.
  await su.query(
    `DELETE FROM agent.agents WHERE workspace_id IN
       (SELECT id FROM workspace.workspaces WHERE owner_id IN
         (SELECT id FROM auth.users WHERE email = $1))`,
    [EMAIL]
  );
  await su.query(
    `DELETE FROM workspace.workspaces WHERE owner_id IN
       (SELECT id FROM auth.users WHERE email = $1)`,
    [EMAIL]
  );
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL]);

  // Seed: one user + its identity.principals row (D8 invariant — accounts-api
  // does this on signup; we go direct here to keep the surface small).
  const user = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Bootstrap Test','x') RETURNING id`,
    [EMAIL]
  )).rows[0];
  user.email = EMAIL;
  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     VALUES ('human', $1, 'Bootstrap Test')
     ON CONFLICT (user_id) DO NOTHING`,
    [user.id]
  );
  const ownerPrincipalId = (await su.query(
    `SELECT id FROM identity.principals WHERE user_id = $1`,
    [user.id]
  )).rows[0].id;

  const token = mintToken(user);

  // ── 1) HTTP POST /v1/workspaces → 201 ───────────────────────────────────────
  console.log('\n── POST /v1/workspaces (first create) ───────────────────────────');
  const wsName = `bootstrap-${process.pid}-${Date.now()}`;
  const created = await http('POST', '/v1/workspaces', token, {
    name: wsName,
    type: 'standard',
    visibility: 'private',
  });
  if (created.status !== 201) {
    console.error('  ↳ POST debug:', created.status, JSON.stringify(created.body).slice(0, 300));
  }
  check('POST → 201', created.status === 201);
  const workspaceId = created.body?.data?.workspace?.id;
  check('response has workspace.id', typeof workspaceId === 'string' && workspaceId.length > 0);

  if (!workspaceId) {
    console.error('\n❌ cannot continue without workspace.id');
    process.exit(1);
  }

  // ── 2) workspace row + NATS account triple populated ────────────────────────
  console.log('\n── workspace.workspaces row + NATS account fields ───────────────');
  const wsRow = (await su.query(
    `SELECT id, name, owner_id, type, visibility,
            nats_account_public_key, nats_account_jwt, nats_account_seed_ciphertext
       FROM workspace.workspaces WHERE id = $1`,
    [workspaceId]
  )).rows[0];
  check('workspace row exists', !!wsRow);
  check(`workspace.name === '${wsName}'`, wsRow?.name === wsName);
  check('workspace.owner_id matches creator', wsRow?.owner_id === user.id);
  check('workspace.type === standard', wsRow?.type === 'standard');
  check('workspace.visibility === private', wsRow?.visibility === 'private');
  check('nats_account_public_key populated (PR4 P3 account mint)', !!wsRow?.nats_account_public_key);
  check('nats_account_jwt populated', !!wsRow?.nats_account_jwt);
  check('nats_account_seed_ciphertext populated (PR5 AAD-bound)', !!wsRow?.nats_account_seed_ciphertext);

  // ── 3) owner workspace_members row with context_prefs ──────────────────────
  console.log('\n── workspace.workspace_members (owner row + D45 context_prefs) ──');
  const memberRow = (await su.query(
    `SELECT principal_id, role, context_prefs
       FROM workspace.workspace_members
      WHERE workspace_id = $1 AND principal_id = $2`,
    [workspaceId, ownerPrincipalId]
  )).rows[0];
  check('owner workspace_members row created', !!memberRow);
  check("owner role === 'owner'", memberRow?.role === 'owner');
  check('context_prefs JSONB present (D45 — seeded from principal default)',
    memberRow?.context_prefs && typeof memberRow.context_prefs === 'object');

  // ── 4) Nomik seeded with the locked shape ─────────────────────────────────
  console.log('\n── agent.agents Nomik row (OracleSeeder.seed) ──────────────────');
  // Identity-collapse Phase 1: lookup by kind='oracle' (schema-canonical
  // discriminator, mig 020) instead of role='oracle' (operator-facing label).
  const oracleRow = (await su.query(
    `SELECT id, name, role, kind, engine, model, status, priority, type, persona,
            identity_text, persona_version, owner_id
       FROM agent.agents
      WHERE workspace_id = $1 AND kind = 'oracle'`,
    [workspaceId]
  )).rows[0];
  check('Oracle agent row exists', !!oracleRow);
  check("Nomik role === 'oracle'", oracleRow?.role === 'oracle');
  check("Nomik kind === 'oracle'", oracleRow?.kind === 'oracle');
  check("Nomik engine === 'claude'", oracleRow?.engine === 'claude');
  check("Nomik model === 'claude-sonnet-4-6' (Sonnet is the seeded default)",
    oracleRow?.model === 'claude-sonnet-4-6');
  check("Nomik status === 'active'", oracleRow?.status === 'active');
  check("Nomik type === 'assistant'", oracleRow?.type === 'assistant');
  check('Oracle persona.alwaysOn === true', oracleRow?.persona?.alwaysOn === true);
  // oracleVersion retired in Phase 1 — kind='oracle' is the discriminator now.
  // Identity-collapse Phase 2 (mig 021 + OracleSeeder): identity_text holds the
  // canonical Nomik bio; persona JSONB no longer carries structured fields.
  check('Nomik identity_text contains canonical bio (OracleSeeder + mig 021)',
    typeof oracleRow?.identity_text === 'string' &&
    oracleRow.identity_text.includes('chief-of-staff'));
  check('Nomik persona_version === 1 (mig 021 default)',
    oracleRow?.persona_version === 1);
  check('Oracle persona has NO expertise field (Phase 2 collapse)',
    oracleRow?.persona?.expertise === undefined);
  check('Oracle persona has NO instructions field (Phase 2 collapse)',
    oracleRow?.persona?.instructions === undefined);
  check('Nomik owner_id === creator', oracleRow?.owner_id === user.id);

  const oracleCount = (await su.query(
    `SELECT count(*)::int n FROM agent.agents WHERE workspace_id = $1 AND kind = 'oracle'`,
    [workspaceId]
  )).rows[0].n;
  check('exactly 1 Oracle in this workspace (uniqueness floor on kind)', oracleCount === 1);

  // ── 5) identity.principals mirror for the Oracle ───────────────────────────
  console.log('\n── identity.principals mirror for the Oracle ────────────────────');
  const mirrorRow = oracleRow ? (await su.query(
    `SELECT id, type, agent_id, display_name FROM identity.principals
      WHERE agent_id = $1`,
    [oracleRow.id]
  )).rows[0] : null;
  check("Nomik principal mirror exists (type='agent')",
    mirrorRow?.type === 'agent' && mirrorRow?.agent_id === oracleRow?.id);

  // ── 6) oracle_quota row seeded by AFTER INSERT trigger ─────────────────────
  console.log('\n── workspace.oracle_quota row (DB trigger, free defaults) ───────');
  // `status` is computed at read time by PostgresOracleQuotaRepository
  // (tokens_used vs soft/hard caps) — not a stored column. We assert the
  // stored caps + zero usage, which is the trigger's actual contract.
  const quotaRow = (await su.query(
    `SELECT workspace_id, soft_cap, hard_cap, tokens_used, period_start, period_end
       FROM workspace.oracle_quota WHERE workspace_id = $1`,
    [workspaceId]
  )).rows[0];
  check('oracle_quota row seeded', !!quotaRow);
  check('soft_cap === 1_000_000 (D60 free tier)', quotaRow && String(quotaRow.soft_cap) === '1000000');
  check('hard_cap === 2_000_000 (D60 free tier)', quotaRow && String(quotaRow.hard_cap) === '2000000');
  check('tokens_used === 0', quotaRow && String(quotaRow.tokens_used) === '0');
  check('period_start populated', quotaRow?.period_start instanceof Date);
  check('period_end populated (~30d window)', quotaRow?.period_end instanceof Date);

  // ── 7) (opt-in) Poll for the Oracle's runtime_session_id ───────────────────
  // OracleAutoStart is fire-and-forget — only gated on when the full stack is
  // up (agents-api + runtime-api + Docker + NOMIK_ORACLE_ANTHROPIC_KEY).
  // Otherwise the runtime_session_id stays null and this would always fail.
  if (process.env.EXPECT_ORACLE_AUTOSTART === '1' && oracleRow?.id) {
    console.log('\n── (opt-in) Nomik auto-start runtime_session_id poll ───────────');
    const deadline = Date.now() + 60_000;
    let runtimeSessionId = null;
    while (Date.now() < deadline) {
      const r = (await su.query(
        `SELECT runtime_session_id FROM agent.agents WHERE id = $1`,
        [oracleRow.id]
      )).rows[0];
      if (r?.runtime_session_id) {
        runtimeSessionId = r.runtime_session_id;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    check(
      'Nomik runtime_session_id populated within 60s (agents-api → runtime-api → Docker)',
      !!runtimeSessionId,
      'auto-start did not complete — check agents-api/runtime-api logs + NOMIK_ORACLE_ANTHROPIC_KEY'
    );
  }

  // ── Teardown ───────────────────────────────────────────────────────────────
  // Skipping a "second create" assertion — limitWriteByPrincipal is mounted on
  // POST /v1/workspaces and trips before this test could exercise it, which
  // would be testing the rate-limiter not the bootstrap arc. Nomik uniqueness
  // is already proved structurally by oracle-backfill-test.mjs (the 23505
  // partial unique-index assertion).
  const wsIds = [workspaceId];
  await su.query(`DELETE FROM agent.agents WHERE workspace_id = ANY($1)`, [wsIds]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [wsIds]);
  await su.query(`DELETE FROM identity.principals WHERE user_id = $1`, [user.id]);
  await su.query(`DELETE FROM auth.users WHERE id = $1`, [user.id]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ workspace-create-bootstrap FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ workspace-create-bootstrap PASSED: every synchronous bootstrap row is present + correctly shaped');
}

main().catch((e) => {
  console.error('workspace-create-bootstrap-test error:', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
