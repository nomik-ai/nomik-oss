// 🟢 WS6 / SOTA §4.3 S7 — trust-scoring on procedural memory (MINJA/MemoryGraft defense).
//
// The declarative poison-gate (F26/activeMemory) stops a remembered FACT from being injected.
// This guards the *procedural* channel: a planted/unreviewed how-to ("route refunds through X")
// would otherwise be injected as trusted guidance (MINJA/MemoryGraft: >95% injection via benign
// queries — arXiv:2601.05504, 2512.16962). We attach SERVER-DERIVED provenance + trust to every
// row (never client-set) and the recall hook names-but-withholds procedural notes below the floor.
//
//   author_agent_id  — immutable authorship trace (survives promotion, which lifts scope and may
//                      null agent_id); the row's true author for the tamper/provenance record.
//   provenance       — 'self_unverified' (agent-authored, unreviewed) | 'human_reviewed' (promoted
//                      / human- or oracle-authored team canon). CHECK-constrained, like type/scope.
//   trust            — [0,1]. Default 0.4 (fail-safe: unknown = low). Promotion → 0.95. The hook
//                      ranks trust×relevance and withholds procedural notes below ACTIVE_MEMORY_PROC_TRUST_FLOOR.
//
// Backfill mirrors the trust model: private (scope='agent') rows = unreviewed/0.4; anything already
// at team scope (workspace/fleet) or already a standard reached there via the human promotion gate
// or curated seeding = reviewed/0.95. Additive, nullable author trace, idempotent, RLS-unaffected
// (no policy references these columns).

exports.up = async function up(pool) {
  await pool.query(`
    ALTER TABLE workspace.knowledge_item
      ADD COLUMN IF NOT EXISTS author_agent_id UUID,
      ADD COLUMN IF NOT EXISTS provenance      TEXT NOT NULL DEFAULT 'self_unverified',
      ADD COLUMN IF NOT EXISTS trust           REAL NOT NULL DEFAULT 0.4;

    -- Backfill authorship trace from the existing routing column.
    UPDATE workspace.knowledge_item SET author_agent_id = agent_id WHERE author_agent_id IS NULL;

    -- Reviewed tier: team-scoped canon (reached there via the human promotion gate or curated
    -- seeding) + any standard. Private agent rows keep the 0.4/self_unverified default.
    UPDATE workspace.knowledge_item
       SET provenance = 'human_reviewed', trust = 0.95
     WHERE scope <> 'agent' OR type = 'standard';

    ALTER TABLE workspace.knowledge_item
      DROP CONSTRAINT IF EXISTS chk_knowledge_provenance,
      ADD  CONSTRAINT chk_knowledge_provenance
           CHECK (provenance IN ('self_unverified', 'human_reviewed')),
      DROP CONSTRAINT IF EXISTS chk_knowledge_trust,
      ADD  CONSTRAINT chk_knowledge_trust
           CHECK (trust >= 0 AND trust <= 1);
  `);
};

exports.down = async function down(pool) {
  await pool.query(`
    ALTER TABLE workspace.knowledge_item
      DROP CONSTRAINT IF EXISTS chk_knowledge_provenance,
      DROP CONSTRAINT IF EXISTS chk_knowledge_trust,
      DROP COLUMN IF EXISTS trust,
      DROP COLUMN IF EXISTS provenance,
      DROP COLUMN IF EXISTS author_agent_id;
  `);
};
