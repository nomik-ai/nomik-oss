// 🟡 INFRASTRUCTURE LAYER — D50 finish: chown SECURITY DEFINER functions to postgres.
//
// Under D50 the app role (`agentworkspace_app`) is NOSUPERUSER NOBYPASSRLS,
// so a SECURITY DEFINER function OWNED by that role doesn't actually bypass
// RLS at the SQL layer (the `SET row_security = off` in the function body
// is silently ignored for non-bypassrls executors). Every affected function
// needs an owner that bypasses RLS — `postgres` is the typical target.
//
// Best-effort by design. The chown requires the executing role to be a
// member of the target role (or a superuser). Three environments:
//
//   • DEV (`bootstrap-dev.sh`): migration runs as `agentworkspace` SUPERUSER
//     which can chown freely. `postgres` role typically doesn't exist in
//     dev — early return on the missing-role check, no-op.
//   • CI: migration runs as `agentworkspace_app` which CAN'T chown to
//     `postgres`. The per-function ALTER raises `insufficient_privilege`;
//     we catch + log a NOTICE so the migration succeeds. CI's separate
//     chown step (`ci.yml` "D50 workaround") then does the work as the
//     `postgres` superuser psql connection.
//   • PRODUCTION: deployment must either (a) run migrations as a role with
//     postgres-membership, or (b) run an equivalent chown step out-of-band.
//     This migration documents the contract; it doesn't enforce it.
//
// Idempotent. ALTER FUNCTION OWNER TO is a no-op when owner already matches.
// GRANT EXECUTE is reasserted (ALTER OWNER strips grants).

const FUNCTIONS = [
  'agent.workspace_for_agent(UUID)',
  'agent.all_agent_workspace_links()',
  'workspace.nats_account_seed_cipher_by_workspace(UUID)',
  'workspace.nats_account_pubkey_by_workspace(UUID)',
  'workspace.recompute_fleet_status(UUID)',
];

exports.up = async function (pool) {
  return pool.query(`
    DO $$
    DECLARE
      f TEXT;
      sig TEXT[] := ARRAY[${FUNCTIONS.map((f) => `'${f}'`).join(', ')}];
      target_owner CONSTANT TEXT := 'postgres';
      has_app_role BOOLEAN := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app');
      n_chowned INT := 0;
      n_skipped INT := 0;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = target_owner) THEN
        RAISE NOTICE 'migration 122: role % missing — skipping (dev env)', target_owner;
        RETURN;
      END IF;

      FOREACH f IN ARRAY sig LOOP
        IF to_regprocedure(f) IS NULL THEN
          CONTINUE; -- function not yet created (partial migration history)
        END IF;
        BEGIN
          EXECUTE format('ALTER FUNCTION %s OWNER TO %I', f, target_owner);
          IF has_app_role THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO agentworkspace_app', f);
          END IF;
          n_chowned := n_chowned + 1;
        EXCEPTION WHEN insufficient_privilege THEN
          n_skipped := n_skipped + 1; -- expected in CI; ci.yml's D50 step handles it
        END;
      END LOOP;

      IF n_skipped > 0 THEN
        RAISE NOTICE 'migration 122: chowned %, skipped % (insufficient_privilege — ensure ci.yml D50 step or production bootstrap completes the chown)', n_chowned, n_skipped;
      END IF;
    END $$;
  `);
};

// Down is a no-op. Reverting ownership would re-open the D50 blind-spot —
// we never want this on production. Matches migrations 102 / 091 / agents
// 010 which are likewise up-only.
exports.down = async function (_pool) {};
