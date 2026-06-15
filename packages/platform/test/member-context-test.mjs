#!/usr/bin/env node
// D45 acceptance — proves the member-context schema + seed + validator behave
// end-to-end at the DB layer:
//   1. validateContextPrefs unit checks (good/bad/unknown-key/null-shape)
//   2. principal.context_default round-trip (UPDATE + SELECT)
//   3. workspace-create auto-seeds context_prefs from the principal's default
//      in a single statement (no app-layer round trip)
//   4. workspace-create with a NULL default yields '{}' prefs (no NULL state)
//   5. CHECK constraint forbids context_default on agent principals
//   6. workspace_members.context_prefs is NOT NULL (no nullable column drift)
//
// Self-contained: seeds two users/principals/workspaces, asserts, cleans up.
//
// Usage: pnpm --filter @nomik/platform run test:member-context
// Env: SUPERUSER_DATABASE_URL, PGHOST/PGPORT for the consolidated DB.

import pg from 'pg';
import { validateContextPrefs } from '../dist/index.js';

const HOST = process.env.PGHOST || 'localhost';
const PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PORT}/${DB}`;

const WS_SEED = 'd5111111-d511-d511-d511-d51111111111';
const WS_FRESH = 'd5222222-d522-d522-d522-d52222222222';
const USER_DEFAULT = 'd5333333-d533-d533-d533-d53333333333';
const USER_NODEFAULT = 'd5444444-d544-d544-d544-d54444444444';
const EMAIL_DEFAULT = 'd45-default@test.local';
const EMAIL_NODEFAULT = 'd45-nodefault@test.local';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

// PG JSONB normalizes key order, so JSON.stringify comparisons fail spuriously.
// Compare by canonicalized key-sorted JSON instead.
function canon(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
}
function eqJson(a, b) {
  return canon(a) === canon(b);
}

async function main() {
  // ── 1) validator unit ──────────────────────────────────────────────────────
  console.log('▶ 1) validateContextPrefs');
  const good = validateContextPrefs({
    detail_level: 'medium',
    altitude: 'squad',
    modality: 'summary',
    autonomy_dial: 'tuned',
    nudges_opt_in: false,
    quiet_hours: [{ start: '22:00', end: '07:30', tz: 'Europe/Lisbon' }],
    focus_windows: [{ day: 'mon', start: '09:00', end: '12:00' }]
  });
  check('accepts a full valid payload', good.ok);
  check('empty object is valid', validateContextPrefs({}).ok);
  check('rejects unknown field', !validateContextPrefs({ wat: 1 }).ok);
  check('rejects bad enum', !validateContextPrefs({ altitude: 'galactic' }).ok);
  check('rejects bad HH:MM', !validateContextPrefs({ quiet_hours: [{ start: '25:00', end: '07:00', tz: 'UTC' }] }).ok);
  check('rejects bad day', !validateContextPrefs({ focus_windows: [{ day: 'funday', start: '09:00', end: '10:00' }] }).ok);
  check('rejects non-object', !validateContextPrefs(null).ok);
  check('rejects array', !validateContextPrefs([1, 2]).ok);
  const incoherent = validateContextPrefs({ autonomy_dial: 'low', nudges_opt_in: true });
  check(
    "rejects dial='low' + nudges_opt_in=true (§4 coherence)",
    !incoherent.ok && incoherent.errors.some((e) => e.code === 'INCOHERENT')
  );
  check(
    "accepts dial='low' + nudges_opt_in=false",
    validateContextPrefs({ autonomy_dial: 'low', nudges_opt_in: false }).ok
  );
  check(
    "accepts dial='tuned' + nudges_opt_in=true",
    validateContextPrefs({ autonomy_dial: 'tuned', nudges_opt_in: true }).ok
  );

  // ── 2-6) DB integration ────────────────────────────────────────────────────
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  try {
    // Clean any prior run.
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_SEED, WS_FRESH]]);
    await su.query(`DELETE FROM identity.principals WHERE user_id = ANY((SELECT id FROM auth.users WHERE id = ANY($1)))`, [[USER_DEFAULT, USER_NODEFAULT]]);
    await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [[USER_DEFAULT, USER_NODEFAULT]]);

    // Seed two users + their human principals.
    await su.query(
      `INSERT INTO auth.users (id, email, display_name, password_hash) VALUES
         ($1, $3, 'D45 default', 'x'),
         ($2, $4, 'D45 nodefault', 'x')`,
      [USER_DEFAULT, USER_NODEFAULT, EMAIL_DEFAULT, EMAIL_NODEFAULT]
    );
    await su.query(
      `INSERT INTO identity.principals (type, user_id, display_name)
       SELECT 'human', id, display_name FROM auth.users WHERE id = ANY($1)`,
      [[USER_DEFAULT, USER_NODEFAULT]]
    );

    // ── 2) round-trip context_default on principals ───────────────────────────
    console.log('▶ 2) principal.context_default round-trip');
    const seedDefault = { detail_level: 'high', altitude: 'org', autonomy_dial: 'low', nudges_opt_in: true };
    await su.query(
      `UPDATE identity.principals SET context_default = $2::jsonb WHERE user_id = $1`,
      [USER_DEFAULT, JSON.stringify(seedDefault)]
    );
    const cd = (await su.query(`SELECT context_default FROM identity.principals WHERE user_id = $1`, [USER_DEFAULT])).rows[0];
    check('context_default persisted', eqJson(cd.context_default, seedDefault), { got: cd.context_default, want: seedDefault });

    // ── 3) workspace-create auto-seeds context_prefs from default ────────────
    console.log('▶ 3) workspace-create auto-seed (default → prefs)');
    // Bind app.current_workspace before insert so the AFTER INSERT trigger
    // seed_oracle_quota (migration 103, SECURITY DEFINER as agentworkspace_app
    // which is NOT bypassrls under CI's D50 lockdown) passes the FORCE-RLS
    // insert policy on workspace.oracle_quota.
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_SEED]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'd45-seed', $2)`,
      [WS_SEED, USER_DEFAULT]
    );
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);
    // The repo INSERT uses COALESCE(p.context_default, '{}'). Replicate exactly.
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role, context_prefs)
       SELECT $1, p.id, 'owner', COALESCE(p.context_default, '{}'::jsonb)
       FROM identity.principals p WHERE p.user_id = $2`,
      [WS_SEED, USER_DEFAULT]
    );
    const seeded = (await su.query(
      `SELECT context_prefs FROM workspace.workspace_members m
       JOIN identity.principals p ON p.id = m.principal_id
       WHERE m.workspace_id = $1 AND p.user_id = $2`,
      [WS_SEED, USER_DEFAULT]
    )).rows[0];
    check('context_prefs auto-seeded from default', eqJson(seeded.context_prefs, seedDefault), { got: seeded.context_prefs, want: seedDefault });

    // ── 3b) addHumanMember invite path (D46 starter context) ─────────────────
    console.log('▶ 3b) addHumanMember invite path auto-seeds from default');
    // Invite USER_NODEFAULT into WS_SEED — but first give them a personal default
    // so we can assert the seed actually copied THEIR default (not the workspace
    // owner's). Demonstrates the invitee's own default propagates, not the host's.
    const inviteeDefault = { detail_level: 'low', modality: 'skim', autonomy_dial: 'high', nudges_opt_in: true };
    await su.query(
      `UPDATE identity.principals SET context_default = $2::jsonb WHERE user_id = $1`,
      [USER_NODEFAULT, JSON.stringify(inviteeDefault)]
    );
    // Mirror PostgresMembershipRepository.addHumanMember's exact INSERT.
    const inviteePid = (await su.query(
      `SELECT id FROM identity.principals WHERE user_id = $1`,
      [USER_NODEFAULT]
    )).rows[0].id;
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role, context_prefs)
       SELECT $1, $2, $3, COALESCE(p.context_default, '{}'::jsonb)
       FROM identity.principals p WHERE p.id = $2
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
      [WS_SEED, inviteePid, 'member']
    );
    const invited = (await su.query(
      `SELECT context_prefs FROM workspace.workspace_members
       WHERE workspace_id = $1 AND principal_id = $2`,
      [WS_SEED, inviteePid]
    )).rows[0];
    check("invited member's prefs auto-seeded from THEIR default", eqJson(invited.context_prefs, inviteeDefault), { got: invited.context_prefs, want: inviteeDefault });
    // Clear so step 4 can demonstrate the NULL→'{}' fallback.
    await su.query(`UPDATE identity.principals SET context_default = NULL WHERE user_id = $1`, [USER_NODEFAULT]);

    // ── 4) NULL default → '{}' prefs (no NULL state) ─────────────────────────
    console.log('▶ 4) NULL default → empty-object prefs');
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_FRESH]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'd45-fresh', $2)`,
      [WS_FRESH, USER_NODEFAULT]
    );
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role, context_prefs)
       SELECT $1, p.id, 'owner', COALESCE(p.context_default, '{}'::jsonb)
       FROM identity.principals p WHERE p.user_id = $2`,
      [WS_FRESH, USER_NODEFAULT]
    );
    const fresh = (await su.query(
      `SELECT context_prefs FROM workspace.workspace_members m
       JOIN identity.principals p ON p.id = m.principal_id
       WHERE m.workspace_id = $1 AND p.user_id = $2`,
      [WS_FRESH, USER_NODEFAULT]
    )).rows[0];
    check('prefs default to {} when principal default is NULL', eqJson(fresh.context_prefs, {}));

    // ── 5) agent CHECK constraint ────────────────────────────────────────────
    console.log('▶ 5) human-only CHECK on identity.principals');
    let agentCheckFired = false;
    try {
      await su.query(`BEGIN`);
      await su.query(
        `INSERT INTO identity.principals (type, agent_id, display_name, context_default)
         VALUES ('agent', gen_random_uuid(), 'd45-bad-agent', '{"detail_level":"low"}'::jsonb)`
      );
      await su.query(`ROLLBACK`);
    } catch (e) {
      await su.query(`ROLLBACK`).catch(() => {});
      agentCheckFired = String(e.message || '').includes('context_default_human_only');
    }
    check('agent INSERT with context_default rejected by CHECK', agentCheckFired);

    // ── 6) NOT NULL on context_prefs ─────────────────────────────────────────
    console.log('▶ 6) context_prefs is NOT NULL');
    const colInfo = (await su.query(
      `SELECT is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = 'workspace' AND table_name = 'workspace_members' AND column_name = 'context_prefs'`
    )).rows[0];
    check('column is NOT NULL', colInfo.is_nullable === 'NO', colInfo);
    check("DEFAULT is '{}'::jsonb", String(colInfo.column_default).includes("'{}'"), colInfo);

    // Cleanup
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_SEED, WS_FRESH]]);
    await su.query(`DELETE FROM identity.principals WHERE user_id = ANY($1)`, [[USER_DEFAULT, USER_NODEFAULT]]);
    await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [[USER_DEFAULT, USER_NODEFAULT]]);
  } finally {
    await su.end();
  }

  console.log(failures === 0 ? '\n✅ D45 member-context acceptance PASSED' : `\n❌ ${failures} check(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('member-context-test crashed:', e);
  process.exit(2);
});
