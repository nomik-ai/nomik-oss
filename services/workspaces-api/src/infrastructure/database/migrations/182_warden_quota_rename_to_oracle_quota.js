// @migration-incompatible: ORACLE-UNIFICATION Wave 3 — warden_quota→oracle_quota rename; a transient warden_quota VIEW shim ships in this same migration so any straggler code still resolves the old name. No live code queries warden_quota. Intentional convergence.
// ORACLE-UNIFICATION Wave 3 (2026-06-03) — operator: "no more warden references".
//
// Converge the per-workspace token-quota table onto workspace.oracle_quota, from EITHER start state:
//   A) FRESH DB — migration 103 was edited in place by the ORACLE-UNIFICATION sweep and now creates
//      workspace.oracle_quota directly (+ policies oracle_quota_*, function seed_oracle_quota, trigger
//      workspaces_seed_oracle_quota). There is no warden_quota to rename: this migration only
//      normalises the trigger name + installs the back-compat view.
//   B) PRE-RENAME DB (staging/prod) — the environment applied the ORIGINAL migration 103 (which created
//      workspace.warden_quota + policies warden_quota_*, function seed_warden_quota, trigger
//      workspaces_seed_warden_quota) BEFORE the in-place edit. The MigrationRunner keys on FILENAME and
//      103's filename never changed, so 103 never re-runs there — warden_quota still exists and must be
//      renamed + de-warden'd here.
//
// Earlier this migration did a bare `ALTER TABLE workspace.warden_quota RENAME TO oracle_quota`, which
// aborted on every fresh DB (warden_quota absent) and so blocked the whole migration run. It is now
// fully idempotent + convergent + name-agnostic: it reaches the SAME end-state from A or B, and the
// warden cleanup keys off catalog inspection (pg_trigger / pg_proc / pg_policies) rather than hard-coded
// object names — so it is robust even where prod's exact historical names differ from this checkout
// (the repo's migration history was squashed, so the on-disk 103 is not a reliable record of what prod
// actually applied).
//
// Runs as the privileged migration role (MIGRATION_DATABASE_URL / bootstrap superuser per
// runService.ts + scripts/db/migrate-all.sh + scripts/deploy/bootstrap-db.sh), which owns these objects
// — so the ALTER/RENAME/DROP/CREATE are all permitted.
//
// End state (both paths): table workspace.oracle_quota; policies named oracle_quota_*; exactly one seed
// trigger seed_oracle_quota_on_workspace_insert → workspace.seed_oracle_quota(); NO warden-named policy,
// function, or trigger; a transient workspace.warden_quota VIEW shim (dropped in a later migration).

exports.up = async (db) => {
  // 1. Rename the table only on the pre-rename path (old present, new absent).
  await db.query(`
    DO $$
    BEGIN
      IF to_regclass('workspace.warden_quota') IS NOT NULL
         AND to_regclass('workspace.oracle_quota') IS NULL THEN
        ALTER TABLE workspace.warden_quota RENAME TO oracle_quota;
      END IF;
    END $$;
  `);

  // 2. Rename any warden-named RLS policy carried over by the table rename → oracle_quota_* so naming
  //    converges with the fresh path and no future `DROP POLICY oracle_quota_* ` can miss them. RLS
  //    enforcement is unaffected by the rename (policies bind by OID, not name).
  await db.query(`
    DO $$
    DECLARE p record;
    BEGIN
      IF to_regclass('workspace.oracle_quota') IS NOT NULL THEN
        FOR p IN
          SELECT policyname FROM pg_policies
          WHERE schemaname = 'workspace' AND tablename = 'oracle_quota'
            AND policyname LIKE 'warden\\_quota\\_%'
        LOOP
          EXECUTE format(
            'ALTER POLICY %I ON workspace.oracle_quota RENAME TO %I',
            p.policyname,
            'oracle_quota_' || substring(p.policyname from 'warden_quota_(.*)')
          );
        END LOOP;
      END IF;
    END $$;
  `);

  // 3. Drop EVERY legacy warden-named seed trigger on workspace.workspaces, name-agnostically
  //    (prod's exact historical trigger name is unobservable from here).
  await db.query(`
    DO $$
    DECLARE t record;
    BEGIN
      FOR t IN
        SELECT tgname FROM pg_trigger
        WHERE tgrelid = 'workspace.workspaces'::regclass
          AND NOT tgisinternal
          AND tgname ILIKE '%warden%'
      LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS %I ON workspace.workspaces', t.tgname);
      END LOOP;
    END $$;
  `);

  // 4. Drop EVERY legacy warden-named seed function in the workspace schema. CASCADE mops up any
  //    trigger step 3 somehow missed, guaranteeing the function drop can't fail on a dependency.
  await db.query(`
    DO $$
    DECLARE f record;
    BEGIN
      FOR f IN
        SELECT p.oid::regprocedure AS sig
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'workspace' AND p.proname ILIKE '%warden%quota%'
      LOOP
        EXECUTE format('DROP FUNCTION IF EXISTS %s CASCADE', f.sig);
      END LOOP;
    END $$;
  `);

  // 5. Ensure the canonical oracle seed function (CREATE OR REPLACE → idempotent on both paths).
  await db.query(`
    CREATE OR REPLACE FUNCTION workspace.seed_oracle_quota()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = workspace, public
    AS $$
    BEGIN
      INSERT INTO workspace.oracle_quota (workspace_id)
        VALUES (NEW.id)
        ON CONFLICT (workspace_id) DO NOTHING;
      RETURN NEW;
    END;
    $$
  `);

  // 6. Drop any oracle-named seed trigger (103-fresh name + this migration's own name) and (re)create
  //    exactly one canonical trigger — converges to a single trigger regardless of start state.
  await db.query(`DROP TRIGGER IF EXISTS workspaces_seed_oracle_quota ON workspace.workspaces`);
  await db.query(`DROP TRIGGER IF EXISTS seed_oracle_quota_on_workspace_insert ON workspace.workspaces`);
  await db.query(`
    CREATE TRIGGER seed_oracle_quota_on_workspace_insert
      AFTER INSERT ON workspace.workspaces
      FOR EACH ROW EXECUTE FUNCTION workspace.seed_oracle_quota()
  `);

  // 7. Transient back-compat view for in-flight workers / external dashboards still reading the old
  //    name. Dropped in a later migration once the shim window closes.
  await db.query(`CREATE OR REPLACE VIEW workspace.warden_quota AS SELECT * FROM workspace.oracle_quota`);
};

exports.down = async (db) => {
  await db.query(`DROP VIEW IF EXISTS workspace.warden_quota`);
  await db.query(`
    DO $$
    BEGIN
      IF to_regclass('workspace.oracle_quota') IS NOT NULL
         AND to_regclass('workspace.warden_quota') IS NULL THEN
        ALTER TABLE workspace.oracle_quota RENAME TO warden_quota;
      END IF;
    END $$;
  `);
  await db.query(`
    CREATE OR REPLACE FUNCTION workspace.seed_warden_quota()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = workspace, public
    AS $$
    BEGIN
      INSERT INTO workspace.warden_quota (workspace_id)
        VALUES (NEW.id)
        ON CONFLICT (workspace_id) DO NOTHING;
      RETURN NEW;
    END;
    $$
  `);
  await db.query(`DROP TRIGGER IF EXISTS seed_oracle_quota_on_workspace_insert ON workspace.workspaces`);
  await db.query(`DROP TRIGGER IF EXISTS workspaces_seed_oracle_quota ON workspace.workspaces`);
  await db.query(`
    CREATE TRIGGER seed_warden_quota_on_workspace_insert
      AFTER INSERT ON workspace.workspaces
      FOR EACH ROW EXECUTE FUNCTION workspace.seed_warden_quota()
  `);
  await db.query(`DROP FUNCTION IF EXISTS workspace.seed_oracle_quota()`);
};
