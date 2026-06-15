#!/usr/bin/env node
// WS-ISO cross-tenant — END-TO-END WebSocket gate. The companion to
// http-cross-tenant-test.mjs: Express middleware does NOT run on WS upgrades,
// so the createAuthMiddleware chain that gates HTTP routes is bypassed at the
// upgrade handshake. runtime-api fixes this via `authorizeWsUpgrade` (token
// verification + workspace membership) at server.ts's upgrade dispatch, plus
// per-service resource cross-checks (agent/session/channel must live in the
// claimed workspace). This test proves both layers actually fire on a real
// runtime-api boot — a new WS path mounted without the helper would slip past
// unit tests; here it can't.
//
// Service of record: runtime-api (port 3104). Boots ONLY runtime-api against
// the consolidated DB; seeds users/principals/workspaces/agents/sessions via
// pg superuser, mints JWTs with the same RSA private key runtime-api was
// booted with. NATS-dependent paths (channel stream, events firehose) are
// covered at the upgrade-auth layer; per-message workspace filtering for
// those services is unit-test material outside this end-to-end gate.
//
// Usage: pnpm --filter @nomik/platform run test:runtime-ws-cross-tenant
// Env:   JWT_PRIVATE_KEY         (PEM, same keypair runtime-api was booted with)
//        RUNTIME_URL             (default http://localhost:3104)
//        SUPERUSER_DATABASE_URL  (for seed/teardown; bypasses RLS)

import pg from 'pg';
import jwt from 'jsonwebtoken';
import { WebSocket } from 'ws';

const RUNTIME = process.env.RUNTIME_URL || 'http://localhost:3104';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://agentworkspace:postgres@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || '15432'}/${process.env.CONSOLIDATED_DB || 'agentworkspace_auth'}`;
const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;

if (!PRIVATE_KEY) {
  console.error('JWT_PRIVATE_KEY env required (same keypair runtime-api was booted with)');
  process.exit(2);
}

// Stable test ids so reruns are idempotent.
const WS_A = 'bbbb1111-bbbb-1111-bbbb-1111bbbb1111';
const WS_B = 'bbbb2222-bbbb-2222-bbbb-2222bbbb2222';
const AGENT_A = 'cccc1111-cccc-1111-cccc-1111cccc1111';
const AGENT_B = 'cccc2222-cccc-2222-cccc-2222cccc2222';
const SESSION_A = 'dddd1111-dddd-1111-dddd-1111dddd1111';
const SESSION_B = 'dddd2222-dddd-2222-dddd-2222dddd2222';
const EMAIL_A = 'ws-a@test.local';
const EMAIL_B = 'ws-b@test.local';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`);
    failures++;
  }
}

function mintToken(user) {
  return jwt.sign(
    { userId: user.id, email: user.email, displayName: user.email, isEmailVerified: true, isActive: true, sessionId: user.id },
    PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' }
  );
}

// Agent JWT — `principalType='agent'` carries `principalId` + `workspaceId`
// in the claims directly (no auth.users lookup, no identity.principals mirror
// via user_id). The upgrade authorizer's agent branch reads them straight
// from the token and verifies membership against workspace_members where
// principal_id = claims.principalId. Use the agent's own principal id so the
// membership check (which expects the agent to be a workspace_members row
// per WS-ISO PR-MEMBERS) succeeds for legit agent tokens.
function mintAgentToken({ principalId, workspaceId, displayName = 'test-agent' }) {
  return jwt.sign(
    { principalType: 'agent', principalId, workspaceId, displayName, isActive: true, sessionId: principalId },
    PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' }
  );
}

// Open a WS and resolve with the outcome:
//   { opened: false }                 → upgrade rejected (socket destroyed pre-handshake)
//   { opened: true, closeCode: NNNN } → upgrade succeeded; closeCode may be 1013
//                                        (messaging transport unavailable — NATS
//                                        not started in CI but auth still passed)
// 5s timeout — auth decisions land in <1s; a hang means infra trouble.
function openWs(path) {
  return new Promise((resolve) => {
    const url = `${RUNTIME.replace(/^http/, 'ws')}${path}`;
    const sock = new WebSocket(url);
    let opened = false;
    const finish = (result) => {
      try { sock.terminate(); } catch { /* noop */ }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ opened, closeCode: -1, error: 'timeout' }), 5000);
    sock.on('open', () => { opened = true; });
    sock.on('close', (code) => {
      clearTimeout(timer);
      finish({ opened, closeCode: code });
    });
    sock.on('error', () => {
      // Errors before 'open' = upgrade rejected; errors after = transport hiccup
      // we don't care about for auth verification.
    });
  });
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // ─── Seed ──────────────────────────────────────────────────────────────────
  // Two workspaces (WA, WB), two users (A member of WA, B member of WB), two
  // agents (one per workspace), two sandbox sessions (one per workspace, bound
  // to their respective agents). runtime-api's AGENT_WORKSPACE_RESOLVER will
  // hydrate from agent.agents at boot, so the agents must exist BEFORE the
  // server starts (handled by the CI step's ordering).

  for (const [email, label] of [[EMAIL_A, 'WA'], [EMAIL_B, 'WB']]) {
    await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,$2,'x')
       ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`,
      [email, label]
    );
  }
  const userA = (await su.query(`SELECT id FROM auth.users WHERE email=$1`, [EMAIL_A])).rows[0];
  userA.email = EMAIL_A;
  const userB = (await su.query(`SELECT id FROM auth.users WHERE email=$1`, [EMAIL_B])).rows[0];
  userB.email = EMAIL_B;

  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     SELECT 'human', u.id, u.display_name FROM auth.users u WHERE u.id = ANY($1)
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id`,
    [[userA.id, userB.id]]
  );
  const pA = (await su.query(`SELECT id FROM identity.principals WHERE user_id=$1`, [userA.id])).rows[0].id;
  const pB = (await su.query(`SELECT id FROM identity.principals WHERE user_id=$1`, [userB.id])).rows[0].id;
  // Agent principals come AFTER agent.agents seed (FK fk_principals_agent
  // requires the agent row to exist first). Resolved below.
  let pAgentA;
  let pAgentB;

  for (const [wsId, owner, name] of [[WS_A, userA.id, 'ws-a'], [WS_B, userB.id, 'ws-b']]) {
    // The AFTER INSERT trigger workspaces_seed_oracle_quota fires SECURITY
    // DEFINER as the migration owner (agentworkspace_app in CI's D50 setup —
    // not bypassrls), so it's subject to FORCE RLS on oracle_quota. The
    // insert policy requires `workspace_id = app.current_workspace`. Bind
    // that GUC per-workspace before the insert so the trigger's NEW.id
    // matches and the cascade succeeds. The same need exists in production
    // workspace creation; workspaces-api sets the GUC in its create path.
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsId]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,$2,$3)
       ON CONFLICT (id) DO NOTHING`,
      [wsId, name, owner]
    );
  }
  // Reset the GUC so subsequent statements that DON'T target a specific
  // workspace (membership inserts, agent inserts) don't carry a stale binding.
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
  // Human owners — agents are added below after agents+principals are seeded
  // (the FK chain is workspace_members.principal_id → identity.principals.id;
  // for agent principals that ID doesn't exist until after agent.agents is
  // populated, since identity.principals has FK fk_principals_agent).
  for (const [wsId, principalId, role] of [
    [WS_A, pA, 'owner'],
    [WS_B, pB, 'owner'],
  ]) {
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1,$2,$3)
       ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
      [wsId, principalId, role]
    );
  }

  for (const [agentId, wsId, owner, name] of [[AGENT_A, WS_A, userA.id, 'agent-a'], [AGENT_B, WS_B, userB.id, 'agent-b']]) {
    await su.query(
      `INSERT INTO agent.agents (id, workspace_id, owner_id, name, type, status)
       VALUES ($1,$2,$3,$4,'task','active')
       ON CONFLICT (id) DO UPDATE SET workspace_id=EXCLUDED.workspace_id`,
      [agentId, wsId, owner, name]
    );
  }

  // Agent principals — must come AFTER agent.agents (FK fk_principals_agent).
  // identity.principals CHECK constraint requires (type='agent' AND agent_id
  // NOT NULL AND user_id NULL). The agent principal id is what an agent-typed
  // JWT carries as claims.principalId; the upgrade authorizer checks
  // workspace_members for this principal_id (WS-ISO PR-MEMBERS auto-seeds
  // agent membership at agent create — we mirror that below in the
  // workspace_members loop).
  await su.query(
    `INSERT INTO identity.principals (type, agent_id, display_name)
     VALUES ('agent', $1, 'agent-a-principal'), ('agent', $2, 'agent-b-principal')
     ON CONFLICT (agent_id) WHERE agent_id IS NOT NULL DO UPDATE SET display_name = EXCLUDED.display_name`,
    [AGENT_A, AGENT_B]
  );
  pAgentA = (await su.query(`SELECT id FROM identity.principals WHERE agent_id=$1`, [AGENT_A])).rows[0].id;
  pAgentB = (await su.query(`SELECT id FROM identity.principals WHERE agent_id=$1`, [AGENT_B])).rows[0].id;

  // Now the agent principals exist — add their workspace memberships.
  for (const [wsId, principalId] of [[WS_A, pAgentA], [WS_B, pAgentB]]) {
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1,$2,'member')
       ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
      [wsId, principalId]
    );
  }

  // Sandbox sessions live in the sandbox schema and FK to a sandbox row. The
  // test only needs each session row to carry the right workspace_id so
  // TerminalWebSocketService's findById returns a session whose workspaceId
  // matches (or doesn't match) the claimed ctx.workspaceId for the cross-check.
  for (const [agentId, wsId] of [[AGENT_A, WS_A], [AGENT_B, WS_B]]) {
    // Stable sandbox id derived from the agentId so reseeds are idempotent.
    const sandboxId = agentId.replace(/^cccc/, 'eeee');
    await su.query(
      `INSERT INTO sandbox.sandboxes (id, agent_id, status, configuration, workspace_id, user_id)
       VALUES ($1,$2,'idle','{}'::jsonb,$3,(SELECT owner_id FROM workspace.workspaces WHERE id=$3))
       ON CONFLICT (id) DO UPDATE SET workspace_id=EXCLUDED.workspace_id`,
      [sandboxId, agentId, wsId]
    );
  }
  for (const [sessionId, wsId, agentId, userId] of [
    [SESSION_A, WS_A, AGENT_A, userA.id],
    [SESSION_B, WS_B, AGENT_B, userB.id],
  ]) {
    const sandboxId = agentId.replace(/^cccc/, 'eeee');
    await su.query(
      `INSERT INTO sandbox.sandbox_sessions (id, sandbox_id, workspace_id, agent_id, user_id, status)
       VALUES ($1,$2,$3,$4,$5,'active')
       ON CONFLICT (id) DO UPDATE SET workspace_id=EXCLUDED.workspace_id`,
      [sessionId, sandboxId, wsId, agentId, userId]
    );
  }

  // The resolver hydrated at runtime-api boot from agent.agents. If this test
  // started runtime-api AFTER seeding (CI does), the cache has both agents.
  // If the test reseeds during a long-running server, fall back to PG via
  // AGENT_WORKSPACE_RESOLVER.getOrLoad — which AgentActivityWebSocketService
  // now uses for the cross-check (per c38200d).

  const tokenA = mintToken(userA);
  const tokenB = mintToken(userB);
  const agentTokenA = mintAgentToken({ principalId: pAgentA, workspaceId: WS_A });

  // ─── Tests ─────────────────────────────────────────────────────────────────
  // AgentActivityWebSocketService covers the upgrade auth + agent-workspace
  // cross-check. TerminalWebSocketService covers the session-workspace check.
  // Channel + events + watch use the same upgrade authorizer so their auth
  // paths are proven by the activity cases below; their per-event filtering
  // is unit-test material.

  // 1. Anon — no token. Upgrade authorizer returns null, socket destroyed
  //    before the WS handshake completes.
  let r = await openWs(`/api/sandbox/agents/${AGENT_A}/activity?workspaceId=${WS_A}`);
  check('activity: anon (no token) → upgrade rejected', !r.opened);

  // 2. Valid token but no workspaceId. Human claims need an explicit workspace
  //    (agent claims would pin it; here the user is a human).
  r = await openWs(`/api/sandbox/agents/${AGENT_A}/activity?token=${tokenA}`);
  check('activity: human token, no workspaceId → upgrade rejected', !r.opened);

  // 3. Non-member — A authenticated but not a member of WS_B.
  r = await openWs(`/api/sandbox/agents/${AGENT_B}/activity?token=${tokenA}&workspaceId=${WS_B}`);
  check('activity: A (non-member of WB) → upgrade rejected', !r.opened);

  // 4. Cross-tenant agent path — A is a member of WA but claims WA while
  //    asking for agentB which lives in WB. The resource cross-check must
  //    catch this even though the upgrade authorizer admitted (A is in WA).
  r = await openWs(`/api/sandbox/agents/${AGENT_B}/activity?token=${tokenA}&workspaceId=${WS_A}`);
  check('activity: A in WA + path=agentB (WB) → resource cross-check rejected', !r.opened);

  // 5. Positive baseline — A in WA, agent A in WA. Upgrade succeeds; the
  //    immediate close (1013) when NATS isn't fully connected is fine: we're
  //    proving auth passed, not transport health. Requires the agent resolver
  //    helpers to be re-owned by a bypassrls role in CI (D50 workaround in
  //    .github/workflows/ci.yml). Locally works because the table's owner
  //    role (agentworkspace) is still bypassrls.
  r = await openWs(`/api/sandbox/agents/${AGENT_A}/activity?token=${tokenA}&workspaceId=${WS_A}`);
  check('activity: A in WA + path=agentA → upgrade succeeded', r.opened);

  // 6. Terminal: A in WA but path is sessionB (lives in WB). Multiple rejection
  //    paths achieve isolation here: my session-workspace cross-check closes
  //    with 4403; RLS on sandbox_sessions can also hide the row entirely so
  //    findById returns null and we close 4004 (session not found); auth may
  //    reject pre-upgrade. Any non-normal close is acceptable — the contract
  //    is "user from A can't reach session B's terminal stream", not "via
  //    one specific close code". 1000 = normal close (data delivered) would
  //    be the bug.
  r = await openWs(`/api/sandbox/sessions/${SESSION_B}/terminal?token=${tokenA}&workspaceId=${WS_A}`);
  check('terminal: A in WA + sessionB (WB) → rejected (any non-1000 close)', !r.opened || (r.closeCode !== 1000 && r.closeCode !== -1));

  // 7. Terminal positive — A in WA + sessionA in WA. Upgrade succeeds. The
  //    PTY attach may close with 4004/4003/4005 (no container) but auth
  //    passed (we got the 'open' event before the close).
  r = await openWs(`/api/sandbox/sessions/${SESSION_A}/terminal?token=${tokenA}&workspaceId=${WS_A}`);
  check('terminal: A in WA + sessionA → upgrade succeeded', r.opened);

  // 8. Events firehose — bare upgrade auth. No workspaceId → reject.
  r = await openWs(`/api/sandbox/events?token=${tokenA}`);
  check('events: human token, no workspaceId → upgrade rejected', !r.opened);

  // 9. Events firehose — wrong workspace → reject.
  r = await openWs(`/api/sandbox/events?token=${tokenA}&workspaceId=${WS_B}`);
  check('events: A (non-member of WB) → upgrade rejected', !r.opened);

  // 10. Watch — wrong workspace → reject.
  r = await openWs(`/api/sandbox/fs/watch?token=${tokenA}&workspaceId=${WS_B}`);
  check('watch: A (non-member of WB) → upgrade rejected', !r.opened);

  // ─── Agent JWT path ──────────────────────────────────────────────────────
  // 11. Agent token for agentA + URL workspaceId=WA — claims pin workspace,
  //     authorizer takes agent branch (no auth.users lookup), membership
  //     check passes because pAgentA is seeded as member of WA.
  r = await openWs(`/api/sandbox/agents/${AGENT_A}/activity?token=${agentTokenA}&workspaceId=${WS_A}`);
  check('activity (agent JWT): agent-A in WA + path=agentA → upgrade succeeded', r.opened);

  // 12. Agent token for agentA but URL workspaceId=WB — token pins WA, URL
  //     says WB; authorizer rejects (mismatch guard at upgradeAuth.ts).
  //     Prevents a stolen agent token from being re-scoped via URL spoof.
  r = await openWs(`/api/sandbox/agents/${AGENT_A}/activity?token=${agentTokenA}&workspaceId=${WS_B}`);
  check('activity (agent JWT): token=WA + URL=WB mismatch → upgrade rejected', !r.opened);

  // 13. Tampered token — flip the FIRST char of the signature segment. (The LAST
  // base64url char of an RSA signature carries only padding bits, so flipping it
  // is a no-op ~25% of the time → the token still verifies and this assertion was
  // flaky. The first sig char is always significant, so the signature never verifies.)
  const sigStart = tokenA.lastIndexOf('.') + 1;
  const badTok = tokenA.slice(0, sigStart) + (tokenA[sigStart] === 'A' ? 'B' : 'A') + tokenA.slice(sigStart + 1);
  r = await openWs(`/api/sandbox/agents/${AGENT_A}/activity?token=${badTok}&workspaceId=${WS_A}`);
  check('activity: tampered token → upgrade rejected', !r.opened);

  // ─── Channel WS ──────────────────────────────────────────────────────────
  // 14. Channel that doesn't exist — AgentChannelWebSocketService calls
  //     app.getChannel(channelId) which returns null (channel not registered
  //     in the NATS-backed channel store), so handleUpgrade rejects. Same
  //     code path that catches cross-tenant channel access (a channel
  //     belonging to another workspace would also fail the workspaceId
  //     match). Full cross-tenant channel coverage (seeded channel in WB,
  //     subscriber from WA) needs a NATS-alive smoke step — tracked as
  //     follow-up in reference-ws-auth-tightening memory.
  const fakeChannelId = 'ch-does-not-exist';
  r = await openWs(`/api/sandbox/channels/${fakeChannelId}/stream?token=${tokenA}&workspaceId=${WS_A}`);
  check('channel: A in WA + nonexistent channel → upgrade rejected', !r.opened);

  // 15. Channel — auth/upgrade still required (anon → reject before lookup).
  r = await openWs(`/api/sandbox/channels/${fakeChannelId}/stream`);
  check('channel: anon (no token) → upgrade rejected', !r.opened);

  // 16. Channel — non-member of claimed workspace rejected at upgrade
  //     (before the channel lookup even runs).
  r = await openWs(`/api/sandbox/channels/${fakeChannelId}/stream?token=${tokenA}&workspaceId=${WS_B}`);
  check('channel: A (non-member of WB) → upgrade rejected', !r.opened);

  // 17. Channel #general POSITIVE-open case was attempted here but moved to
  //     a NATS-alive gate. The 2026-05-24 fix (operatorContext.run binding in
  //     the WS upgrade dispatcher, server.ts) needs to be exercised through
  //     a handler that actually reads currentOperator(); for the global
  //     channel that means resolveChannel → globalChannel → store.getGroup,
  //     which requires a live NATS broker + per-workspace account JWT pushed
  //     to the resolver. This test step intentionally runs WITHOUT NATS (per
  //     the comment above test 14: "NATS-dependent paths… covered at the
  //     upgrade-auth layer"), so the open-case lives in `test:vault-container-e2e`
  //     where NATS is bootstrapped. The ALS bind is also observable live via
  //     `✅ Channel stream connected for global` in runtime-api's log on every
  //     /channels/global/stream upgrade against the dev environment.

  // ─── Teardown ─────────────────────────────────────────────────────────────
  // Order: sessions → sandboxes → agents → memberships → workspaces (FK chain).
  // Users + principals stay (cheap to reseed; other tests may want them).
  await su.query(`DELETE FROM sandbox.sandbox_sessions WHERE id = ANY($1)`, [[SESSION_A, SESSION_B]]);
  const sandboxIds = [AGENT_A, AGENT_B].map((a) => a.replace(/^cccc/, 'eeee'));
  await su.query(`DELETE FROM sandbox.sandboxes WHERE id = ANY($1)`, [sandboxIds]);
  // Agent principals FK to agents (ON DELETE CASCADE), so deleting agents
  // also drops the agent principal rows + the workspace_members rows that
  // referenced them. Order: sandboxes → agents → workspaces (FK chain).
  await su.query(`DELETE FROM agent.agents WHERE id = ANY($1)`, [[AGENT_A, AGENT_B]]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ WS cross-tenant FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ WS cross-tenant holds: every WS path verifies token + workspace membership + resource scoping');
}

main().catch((e) => {
  console.error('runtime-ws-cross-tenant-test error:', e.message);
  process.exit(1);
});
