#!/usr/bin/env tsx
// ACTION-APPROVAL-GATE.md P2 — connector dispatch gate + system-execute CI gate.
//
// Proves the Action Gate at the REAL external-effect boundary (actionDispatcher):
//   • an AGENT's consequential connector action is HELD (no handler runs), a
//     pending ApprovalRecord is persisted with the resolved risk category;
//   • a HUMAN is self-authorizing (executes immediately);
//   • the AutonomyDial relaxes a non-floor category at `auto`;
//   • on APPROVE the PLATFORM executes the held action server-side exactly once
//     (D-AG-5) and records the result — the agent never re-performs it;
//   • a replayed resolve is idempotent (never double-executes);
//   • DENY never executes.
//
// Drives the dispatcher + ActionApprovalService directly (no agent JWT needed)
// against real Postgres via the RLS-enforced app role. Skips when PG is absent.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connector-gate

import pg from 'pg';
import crypto from 'node:crypto';

const HOST = process.env.PGHOST || process.env.POSTGRES_HOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || process.env.POSTGRES_PORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const APP_ROLE = process.env.APP_DB_USER || 'agentworkspace_app';
const APP_DB_PASSWORD = process.env.APP_DB_PASSWORD || 'postgres';
const SUPER_USER = process.env.POSTGRES_SUPERUSER || 'agentworkspace';
const SUPER_PASSWORD = process.env.POSTGRES_SUPERUSER_PASSWORD || 'postgres';

process.env.POSTGRES_HOST = HOST;
process.env.POSTGRES_PORT = String(PG_PORT);
process.env.POSTGRES_DB = DB;
process.env.POSTGRES_USER = APP_ROLE;
process.env.POSTGRES_PASSWORD = APP_DB_PASSWORD;
delete process.env.DATABASE_URL;

const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${SUPER_USER}:${SUPER_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const WS = (() => {
  const h = crypto.createHash('sha256').update('connector-gate-ws').digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
})();
const OWNER_EMAIL = 'connector-gate-owner@test.local';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

async function withSuper<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: SUPER_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

// Stub api.github.com so search_code never hits the network; count handler runs.
let githubCalls = 0;
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : (input?.url ?? String(input));
  if (url.startsWith('https://api.github.com/')) {
    githubCalls++;
    return new Response(JSON.stringify({ total_count: 0, items: [] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }
  return realFetch(input as any, init);
}) as typeof globalThis.fetch;

async function preflight(): Promise<{ ok: boolean; reason?: string }> {
  try {
    return await withSuper(async (c) => {
      const tbl = await c.query(`SELECT 1 FROM pg_tables WHERE schemaname='workspace' AND tablename='action_approval'`);
      return tbl.rowCount ? { ok: true } : { ok: false, reason: 'workspace.action_approval missing — run pnpm migrate' };
    });
  } catch (err) {
    return { ok: false, reason: `Postgres unreachable at ${HOST}:${PG_PORT} — ${(err as Error).message}` };
  }
}

let bindingId = '';
async function seed(): Promise<void> {
  const { encryptSecret } = await import('@nomik/platform');
  await withSuper(async (c) => {
    const u = await c.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active)
       VALUES ($1,$1,'x',true) ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`,
      [OWNER_EMAIL],
    );
    const ownerUserId = u.rows[0]!.id;
    const p = await c.query<{ id: string }>(
      `INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human',$1,$2)
       ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`,
      [ownerUserId, OWNER_EMAIL],
    );
    const ownerPrincipalId = p.rows[0]!.id;
    await c.query(`SELECT set_config('app.current_workspace',$1,false)`, [WS]);
    await c.query(`INSERT INTO workspace.workspaces (id,name,owner_id) VALUES ($1,'gate-ws',$2) ON CONFLICT (id) DO NOTHING`, [WS, ownerUserId]);
    await c.query(`SELECT set_config('app.current_workspace','',false)`);

    bindingId = crypto.randomUUID();
    const keyName = `connector:github:${bindingId}`;
    const ciphertext = encryptSecret(JSON.stringify({ access_token: 'ghp_gate_test' }), WS);
    await c.query(
      `INSERT INTO workspace.vault_secrets (workspace_id,key_name,ciphertext,created_by_principal_id) VALUES ($1,$2,$3,$4)`,
      [WS, keyName, ciphertext, ownerPrincipalId],
    );
    await c.query(
      `INSERT INTO workspace.connector_binding (id,workspace_id,kind,status,credentials_vault_ref,created_by_principal_id,auth_mode)
       VALUES ($1,$2,'github','active',$3,$4,'oauth')`,
      [bindingId, WS, keyName, ownerPrincipalId],
    );
  });
}

async function cleanup(): Promise<void> {
  await withSuper(async (c) => {
    await c.query(`DELETE FROM workspace.workspaces WHERE id=$1`, [WS]);
    await c.query(`DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email=$1)`, [OWNER_EMAIL]);
    await c.query(`DELETE FROM auth.users WHERE email=$1`, [OWNER_EMAIL]);
  });
}

// github.api is an Octokit SDK passthrough — { method: <dot-path>, params }.
// REDESIGN-grants (2026-05-31) — `rest.search.code` is now classified as a
// READ verb by resolveRiskCategory's universal read/write split → gate bypass,
// no approval. To exercise the held-for-approval path this test needs, we
// use a WRITE verb (rest.issues.create) which the classifier correctly
// holds as 'release' risk on the github connector.
const SEARCH = { method: 'rest.search.code', params: { q: 'repo:o/r useEffect' } };
const WRITE = { method: 'rest.issues.create', params: { owner: 'o', repo: 'r', title: 'test', body: 'gated' } };

async function main() {
  const pre = await preflight();
  if (!pre.ok) { console.warn(`[skip] connector-gate — ${pre.reason}`); process.exit(0); }

  await cleanup();
  await seed();

  const { Database, silentLogger } = await import('@nomik/platform');
  const { dispatchConnectorAction } = await import('../../src/modules/connectors/actionDispatcher');
  const { ActionApprovalRepository } = await import('../../src/modules/approvals/ActionApprovalRepository');
  const { ActionApprovalService } = await import('../../src/modules/approvals/ActionApprovalService');
  // EXPLICIT config, not Database(undefined): the dynamic actionDispatcher
  // import above pulls in the service config chain → `dotenv/config` → the
  // local .env RE-POPULATES the DATABASE_URL this file deleted at module top,
  // silently pointing the dispatcher at the DEV database (:15432) while the
  // super-client seeds the test database — every dispatch then red-herrings
  // as binding-not-found. CI has no .env so the trap is dev-machine-only.
  const db = new Database(
    { host: HOST, port: PG_PORT, database: DB, user: APP_ROLE, password: APP_DB_PASSWORD },
    silentLogger(),
  );
  const approvals = new ActionApprovalRepository(db);
  const service = new ActionApprovalService(db);

  const run = <T>(fn: () => Promise<T>, principalId = 'agent-a') => db.runInWorkspace({ workspaceId: WS, principalId }, fn);

  try {
    // Seed-visibility preflight: the dispatcher reads the binding through THIS
    // db (app role, RLS-scoped). If this is 0 the failure is env/RLS plumbing,
    // not gate logic — every downstream check would red-herring as
    // binding-not-found otherwise.
    const vis = await run(() => db.query<{ n: number; ws: string | null; who: string }>(
      `SELECT (SELECT count(*)::int FROM workspace.connector_binding WHERE id = $1) AS n,
              current_setting('app.current_workspace', true) AS ws,
              current_user AS who`, [bindingId],
    ));
    check('seeded binding visible through app-role scoped client', vis.rows[0]?.n === 1, vis.rows[0]);

    // ── agent → HELD ──────────────────────────────────────────────────────────
    console.log('\n▶ agent · github (release) → held (no handler runs)');
    githubCalls = 0;
    const held = await run(() => dispatchConnectorAction({ db }, {
      workspaceId: WS, bindingId, actionName: 'api', input: WRITE, principalId: 'agent-a',
      gate: { principalType: 'agent', requesterId: 'agent-a', approvals },
    }));
    check('result is not ok', held.ok === false);
    check('code = approval-required', held.ok === false && held.code === 'approval-required', held);
    check('riskCategory = release', held.ok === false && held.riskCategory === 'release');
    check('approvalId returned', held.ok === false && typeof held.approvalId === 'string');
    check('handler did NOT run (no github call)', githubCalls === 0);
    const heldId = held.ok === false ? held.approvalId! : '';
    const heldRec = await run(() => approvals.getById(heldId));
    check('pending approval row persisted', heldRec?.status === 'pending' && heldRec.riskCategory === 'release');
    if (!heldRec || heldRec.action.bindingId !== bindingId || heldRec.action.actionName !== 'api') {
      console.error('held action mismatch:', JSON.stringify(heldRec?.action, null, 2));
    }
    check('held action is replayable (binding+action stored)',
      heldRec?.action.bindingId === bindingId && heldRec?.action.actionName === 'api');
    // Input shape check via field comparison (avoids JSON.stringify key-order brittleness).
    const heldInput = heldRec?.action.input as { method?: string; params?: { owner?: string; repo?: string; title?: string; body?: string } } | undefined;
    check('held input.method preserved', heldInput?.method === WRITE.method);
    check('held input.params.owner preserved', heldInput?.params?.owner === WRITE.params.owner);
    check('held input.params.title preserved', heldInput?.params?.title === WRITE.params.title);

    // REDESIGN-grants (2026-05-31) — read verbs bypass the gate entirely.
    // Quick sanity check that the universal read/write split fires here too.
    githubCalls = 0;
    const readPath = await run(() => dispatchConnectorAction({ db }, {
      workspaceId: WS, bindingId, actionName: 'api', input: SEARCH, principalId: 'agent-b',
      gate: { principalType: 'agent', requesterId: 'agent-b', approvals },
    }), 'agent-b');
    check('read verb (rest.search.code) bypasses gate — ok=true', readPath.ok === true);
    check('read verb invoked the handler', githubCalls === 1);

    // ── human → executes (self-authorizing) ────────────────────────────────────
    console.log('\n▶ human · github → executes immediately (no hold)');
    githubCalls = 0;
    const asHuman = await run(() => dispatchConnectorAction({ db }, {
      workspaceId: WS, bindingId, actionName: 'api', input: WRITE, principalId: 'human-1',
      gate: { principalType: 'human', requesterId: 'human-1', approvals },
    }), 'human-1');
    check('human dispatch ok', asHuman.ok === true);
    check('human handler ran (github call)', githubCalls === 1);

    // ── autonomy relax ──────────────────────────────────────────────────────────
    console.log('\n▶ agent · github + autonomy releases=auto → executes (relaxed)');
    githubCalls = 0;
    const relaxed = await run(() => dispatchConnectorAction({ db }, {
      workspaceId: WS, bindingId, actionName: 'api', input: WRITE, principalId: 'agent-a',
      gate: { principalType: 'agent', requesterId: 'agent-a', approvals, autonomy: { releases: 'auto' as const } },
    }));
    check('relaxed dispatch ok', relaxed.ok === true);
    check('relaxed handler ran', githubCalls === 1);

    // ── system-execute on approve ───────────────────────────────────────────────
    console.log('\n▶ approve the held action → platform executes server-side exactly once');
    githubCalls = 0;
    const outcome = await run(() => service.resolveAndMaybeExecute(heldId, 'approve', 'human-1', undefined), 'human-1');
    check('resolve changed=true', outcome.changed === true);
    check('platform executed', outcome.executed === true);
    check('executed exactly once (one github call)', githubCalls === 1);
    check('record status = executed', outcome.record?.status === 'executed');
    check('result captured on record', !!outcome.record?.result);
    check('audit has executed-by-system', !!outcome.record?.audit.some((a) => a.event === 'executed' && a.by === 'system'));

    // ── idempotent re-approve ────────────────────────────────────────────────────
    console.log('\n▶ replayed resolve is a no-op (never double-executes)');
    githubCalls = 0;
    const again = await run(() => service.resolveAndMaybeExecute(heldId, 'approve', 'human-2', undefined), 'human-2');
    check('replay changed=false', again.changed === false);
    check('replay executed=false', again.executed === false);
    check('no extra github call on replay', githubCalls === 0);

    // ── deny never executes ──────────────────────────────────────────────────────
    console.log('\n▶ deny → never executes');
    githubCalls = 0;
    // Use a DIFFERENT input than the earlier held/executed write — auto-
    // idempotency would otherwise dedupe this dispatch onto the executed
    // row from earlier and there'd be nothing pending to deny.
    const DENY_INPUT = { method: 'rest.issues.create', params: { owner: 'o', repo: 'r', title: 'deny-test', body: 'should-not-execute' } };
    const toDeny = await run(() => dispatchConnectorAction({ db }, {
      workspaceId: WS, bindingId, actionName: 'api', input: DENY_INPUT, principalId: 'agent-a',
      gate: { principalType: 'agent', requesterId: 'agent-a', approvals },
    }));
    const denyId = toDeny.ok === false ? toDeny.approvalId! : '';
    const denied = await run(() => service.resolveAndMaybeExecute(denyId, 'deny', 'human-1', 'nope'), 'human-1');
    check('denied status', denied.record?.status === 'denied');
    check('deny did not execute', denied.executed === false && githubCalls === 0);

    // ── STANDING GRANTS: approve once, future calls pass through ─────────────
    // REDESIGN-grants (2026-05-31). On approve+execute, the platform creates
    // a row in workspace.action_grant keyed on (workspace, agent, connector
    // kind, action name, verb). Subsequent dispatches from the same agent
    // for the same VERB bypass the gate entirely — no fresh approval, no
    // operator prompt. Different verb (or different agent) still holds.
    console.log('\n▶ standing grants: approve write once → same-verb dispatches bypass');
    const { ActionGrantRepository } = await import('../../src/modules/approvals/ActionGrantRepository');
    const grants = new ActionGrantRepository(db);

    // Verify a grant row was created from the earlier approve (rest.issues.create).
    const writeGrants = await run(() => grants.listActive({ workspaceId: WS, requesterId: 'agent-a' }));
    const issueCreateGrant = writeGrants.find((g) => g.connectorKind === 'github' && g.verb === 'write');
    check('grant created on prior approve+execute', !!issueCreateGrant);
    check('grant.actionName = api', issueCreateGrant?.actionName === 'api');
    check('grant.grantedBy = approver', issueCreateGrant?.grantedBy === 'human-1');

    // Same-verb dispatch with DIFFERENT input (different title/body) — should bypass.
    githubCalls = 0;
    const SAME_VERB_DIFFERENT_INPUT = { method: 'rest.issues.create', params: { owner: 'o', repo: 'r', title: 'second-issue', body: 'no-approval-needed' } };
    const bypassed = await run(() => dispatchConnectorAction({ db }, {
      workspaceId: WS, bindingId, actionName: 'api', input: SAME_VERB_DIFFERENT_INPUT, principalId: 'agent-a',
      gate: { principalType: 'agent', requesterId: 'agent-a', approvals, grants },
    }));
    check('grant bypass → ok=true (no hold)', bypassed.ok === true);
    check('grant bypass → handler ran (1 github call)', githubCalls === 1);

    // Same-verb dispatch from a DIFFERENT agent — should still hold (grants are per-agent).
    githubCalls = 0;
    const otherAgent = await run(() => dispatchConnectorAction({ db }, {
      workspaceId: WS, bindingId, actionName: 'api', input: SAME_VERB_DIFFERENT_INPUT, principalId: 'agent-c',
      gate: { principalType: 'agent', requesterId: 'agent-c', approvals, grants },
    }), 'agent-c');
    check('different agent → still held (grants per-agent)', otherAgent.ok === false && otherAgent.code === 'approval-required');
    check('different agent → handler NOT run', githubCalls === 0);

    // Revoke the grant; the next same-verb dispatch holds again.
    if (issueCreateGrant) {
      await run(() => grants.revoke({ grantId: issueCreateGrant.id, revokedBy: 'human-1', reason: 'test revoke' }));
      const revoked = await run(() => grants.findActive({
        workspaceId: WS, requesterId: 'agent-a', connectorKind: 'github', actionName: 'api', verb: 'write',
      }));
      check('grant revocation removes active grant', revoked === null);

      githubCalls = 0;
      const afterRevoke = await run(() => dispatchConnectorAction({ db }, {
        workspaceId: WS, bindingId, actionName: 'api',
        input: { method: 'rest.issues.create', params: { owner: 'o', repo: 'r', title: 'after-revoke', body: 'should-hold' } },
        principalId: 'agent-a',
        gate: { principalType: 'agent', requesterId: 'agent-a', approvals, grants },
      }));
      check('post-revoke dispatch → held again', afterRevoke.ok === false && afterRevoke.code === 'approval-required');
      check('post-revoke → handler NOT run', githubCalls === 0);
    }
  } finally {
    await db.close();
    await cleanup();
    globalThis.fetch = realFetch;
  }

  console.log(`\n${failures === 0 ? '✅ connector gate PASSED' : `❌ ${failures} check(s) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('fatal:', e); process.exit(2); });
