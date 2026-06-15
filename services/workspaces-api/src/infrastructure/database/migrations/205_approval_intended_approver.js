// 🟡 INFRASTRUCTURE LAYER — NDB-0 (approval KV→PG drain): the named approver.
//
// Agent-raised judgment gates (adhoc / agent.hire / workflow.activate) carry the approver the
// requester NAMED — on the legacy AGENT_APPROVALS KV this was the writer-extension
// `intendedApproverPrincipalId`, which both routed the notify AND gated the agent-side resolve
// (named-approver-or-Oracle, mcp index.ts authority check). Consolidating those approvals into
// workspace.action_approval requires the hint to survive: this column is the peer-resolve
// authority input (evaluatePeerResolve) and the card's "assigned to" rendering.
//
// NEVER a floor override — money/destructive resolution stays human-only regardless of who is
// named (enforced server-side at the peer-resolve route). NULL = unassigned (Oracle-or-human
// only). Column on the already-RLS'd table → no policy change. Additive + reversible.

// Also lands `hire` (JSONB) — the canonical ApprovalRecord carries first-class hire decoration
// ({role, expertise, hireId?} for request_agent gates) and the transition event models it, but
// the PG repo had no column and silently dropped it on create; the KV→PG drain needs it durable
// (HireMaterializer + the approval card both render it).

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.action_approval
      ADD COLUMN IF NOT EXISTS intended_approver_principal_id TEXT,
      ADD COLUMN IF NOT EXISTS hire JSONB;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.action_approval
      DROP COLUMN IF EXISTS hire,
      DROP COLUMN IF EXISTS intended_approver_principal_id;
  `);
};
