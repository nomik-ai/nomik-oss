// 🟡 INFRASTRUCTURE — SKILL-FACTORY Step 0: version provenance on seeded skills.
//
// Additive, nullable columns on workspace.knowledge_item so a seeded skill row records WHICH catalog
// version it came from (@nomik/skills). Lets the knowledge UI show a skill's version, and is the data
// foundation for versioning/diff + the score-gated promotion guard (docs/specs/SKILL-FACTORY.md §2/§4).
//
//   skill_version  — monotonic catalog version (NULL for non-skill rows + pre-existing rows)
//   rules_hash     — sha256 of the skill's RULES block (the load-bearing part; the unit scored + diffed)
//   skill_source   — 'baseline:vN' (seeded from the catalog) | 'workspace-fork' (locally customized)
//
// Nullable + IF NOT EXISTS → safe, idempotent, RLS-unaffected (no policy references these columns).

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.knowledge_item
      ADD COLUMN IF NOT EXISTS skill_version INTEGER,
      ADD COLUMN IF NOT EXISTS rules_hash    TEXT,
      ADD COLUMN IF NOT EXISTS skill_source  TEXT;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.knowledge_item
      DROP COLUMN IF EXISTS skill_version,
      DROP COLUMN IF EXISTS rules_hash,
      DROP COLUMN IF EXISTS skill_source;
  `);
};
