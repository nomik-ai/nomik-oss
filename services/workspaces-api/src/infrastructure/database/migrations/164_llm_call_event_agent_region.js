// 🟡 INFRASTRUCTURE LAYER — TOOL-ECONOMICS Phase 3.5+ — sandbox region telemetry.
//
// Adds workspace.llm_call_event.agent_region — the geographic region the SANDBOX
// is deployed in (env AGENT_REGION, fall-through to COOLIFY_REGION / FLY_REGION /
// AWS_REGION / GCP_REGION / RAILWAY_REGION). Pairs with provider_region (where
// the LLM upstream actually served the call) so the Provider Health panel can
// diff cross-region latency.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §0.9 — "edge" dimension under operator audit
// 2026-06-01 ("do you have the engine, the model, the provider, the edge etc?").
//
// Nullable, no default — existing rows stay NULL. No index: dimensionality is low
// (one per deploy region), grouping queries are infrequent, and the provider+ts
// index already supports the common dashboards. Reads RLS-scoped via the existing
// llm_call_event_isolation policy.

exports.up = async function up(pool) {
  await pool.query(`
    ALTER TABLE workspace.llm_call_event
      ADD COLUMN IF NOT EXISTS agent_region TEXT;

    COMMENT ON COLUMN workspace.llm_call_event.agent_region IS
      'Sandbox deployment region (env AGENT_REGION / COOLIFY_REGION / FLY_REGION / cloud-region).
       Distinct from provider_region (upstream LLM serving region). Operator dashboards diff the
       two to spot cross-region cost (AWS xR egress) or latency tax. Worker-injected, never engine-injected.';
  `);
};

exports.down = async function down(pool) {
  await pool.query(`
    ALTER TABLE workspace.llm_call_event
      DROP COLUMN IF EXISTS agent_region;
  `);
};
