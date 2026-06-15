// 🟡 INFRASTRUCTURE LAYER — Add request_id to auth.sso_audit_log.
//
// Foundation for D-BO-22 + §5.9.7 cross-service request trace. The column is
// NULLable (existing rows have no id; future writes start populating as the
// audit emitters grow plumbing — emitter change is a separate follow-up per
// dispatch P1.7 "DO NOT thread the request_id into the existing audit
// emitters in this commit").
//
// Spec: docs/specs/BACKOFFICE.md §5.9.7 + D-BO-22.
// Dispatch: docs/specs/BACKOFFICE-P1.6-P1.9-DISPATCH.md §2 P1.7.

exports.up = async function (pool) {
  await pool.query(`
    ALTER TABLE auth.sso_audit_log
      ADD COLUMN IF NOT EXISTS request_id TEXT;

    CREATE INDEX IF NOT EXISTS idx_sso_audit_log_request_id
      ON auth.sso_audit_log (request_id);
  `);
};

exports.down = async function (pool) {
  await pool.query(`
    DROP INDEX IF EXISTS auth.idx_sso_audit_log_request_id;
    ALTER TABLE auth.sso_audit_log DROP COLUMN IF EXISTS request_id;
  `);
};
