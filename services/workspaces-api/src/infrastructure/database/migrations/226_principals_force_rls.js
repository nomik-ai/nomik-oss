// 🟡 INFRASTRUCTURE LAYER — complete the identity.principals RLS fence: ENABLE → FORCE.
//
// Migration 146 ENABLEd RLS on identity.principals but deliberately did NOT FORCE it: at that
// time the app role still OWNED the table, and ENABLE never applies to the owner — so FORCE
// would have been the only fence, but the SECURITY DEFINER prerequisites (migrations 148/149/153)
// weren't in place yet. Mig 146's header says so verbatim: "ENABLE only (no FORCE) … FORCE waits
// for D50."
//
// D50 has since landed: the app connects as the demoted `agentworkspace_app` (rolsuper=f,
// rolbypassrls=f), which is NOT the table owner, so principals_select (self-OR-co-membership)
// already applies to it. This migration FORCEs RLS so the fence also binds the table OWNER (now
// the migrations-only `agentworkspace` superuser), closing the residual owner-bypass footgun and
// matching the FORCE posture every other tenant table already carries (workspace.*, agent.agents,
// sandbox.*, records.*).
//
// Idempotent (re-FORCE is a no-op) + reversible. No data change; the policies are untouched.

exports.up = async function (pool) {
  return pool.query(`ALTER TABLE identity.principals FORCE ROW LEVEL SECURITY;`);
};

exports.down = async function (pool) {
  return pool.query(`ALTER TABLE identity.principals NO FORCE ROW LEVEL SECURITY;`);
};
