// 🟡 INFRASTRUCTURE LAYER — fix member_context_model policy shape (P0-2 remediation).
//
// Migration 144 mis-classified workspace.member_context_model as a "triple SELECT/INSERT/UPDATE"
// table. Actual shape: SELECT/INSERT/DELETE (no UPDATE). Mig 144 therefore:
//   - Recreated SELECT/INSERT correctly (UUID-direct) — KEEP
//   - Created an UPDATE policy that didn't exist before — DROP (would silently allow updates
//     that were previously denied by absence-of-policy)
//   - Left DELETE policy text-cast — REWRITE to UUID-direct
//
// This migration is the cleanup: drop the spurious UPDATE, rewrite DELETE UUID-direct.

const WS_PRED = `workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid`;

exports.up = async function (pool) {
  return pool.query(`
    -- Remove the spurious UPDATE policy mig 144 added (no UPDATE policy existed in the original schema).
    DROP POLICY IF EXISTS member_context_model_update ON workspace.member_context_model;

    -- Replace text-cast DELETE with UUID-direct DELETE (mig 144 didn't touch it because the
    -- triplePolicies helper only dropped select/insert/update, not delete).
    DROP POLICY IF EXISTS member_context_model_delete ON workspace.member_context_model;
    CREATE POLICY member_context_model_delete ON workspace.member_context_model FOR DELETE
      USING (${WS_PRED});
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    -- Restore mig 144's (incorrect) state: recreate the UPDATE policy + put DELETE back to text-cast.
    CREATE POLICY member_context_model_update ON workspace.member_context_model FOR UPDATE
      USING (${WS_PRED}) WITH CHECK (${WS_PRED});

    DROP POLICY IF EXISTS member_context_model_delete ON workspace.member_context_model;
    CREATE POLICY member_context_model_delete ON workspace.member_context_model FOR DELETE
      USING ((workspace_id)::text = current_setting('app.current_workspace', true));
  `);
};
