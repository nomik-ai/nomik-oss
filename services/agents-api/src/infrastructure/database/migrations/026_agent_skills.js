// 🟡 INFRASTRUCTURE LAYER — first-class agent skills (queryable capability tags).
//
// WS-WORKFLOWS agent_task selector resolution needs to pick an agent by SKILL
// (e.g. {skill:'support_triage'}), not just role/squad. Expertise was only ever
// captured loosely inside the persona JSONB (persona.expertise) — not a queryable,
// indexable column. This adds `skills TEXT[]` with a GIN index so a workflow can
// resolve `skills && ARRAY['support_triage']` in one indexed lookup, and the squad
// orchestration / hire flow can populate it at create time.
//
// Backfill: seed `skills` from the existing persona.expertise array (the only
// place expertise lived) so already-hired agents are immediately selectable;
// fall back to the legacy `tags` JSON array when persona has no expertise.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE agents
      ADD COLUMN IF NOT EXISTS skills TEXT[] NOT NULL DEFAULT '{}'::text[];

    -- GIN index → fast array-overlap (skills && ARRAY[...]) for selector resolution.
    CREATE INDEX IF NOT EXISTS idx_agents_skills_gin ON agents USING GIN (skills);

    -- Backfill from persona.expertise (a JSONB string array) where present.
    UPDATE agents
       SET skills = ARRAY(SELECT jsonb_array_elements_text(persona->'expertise'))
     WHERE jsonb_typeof(persona->'expertise') = 'array'
       AND COALESCE(array_length(skills, 1), 0) = 0;

    -- Otherwise fall back to the legacy tags JSON array (TEXT column holding JSON).
    UPDATE agents
       SET skills = ARRAY(SELECT jsonb_array_elements_text(tags::jsonb))
     WHERE jsonb_typeof(tags::jsonb) = 'array'
       AND COALESCE(array_length(skills, 1), 0) = 0
       AND jsonb_typeof(persona->'expertise') IS DISTINCT FROM 'array';
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS idx_agents_skills_gin;
    ALTER TABLE agents DROP COLUMN IF EXISTS skills;
  `);
};
