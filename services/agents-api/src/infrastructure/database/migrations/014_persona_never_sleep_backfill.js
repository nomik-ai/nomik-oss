// 🟡 INFRASTRUCTURE LAYER — D-STBY-1..3 of AGENT-RUNTIME-REFERENCE.md §17.5.
//
// Promotes standby from a host env role-regex (AGENT_STANDBY_EXEMPT_ROLES, default
// 'manager|orchestrator|principal|lead') to a PER-AGENT persona attribute:
//   * `persona.neverSleep: boolean`            — canonical
//   * `persona.alwaysOn: boolean`              — legacy alias (Nomik already has it)
//   * `persona.standbyIdleMinutes: integer`    — override (default 5 in worker code)
//
// Both keys ride the existing persona delivery (D-PERS-1..3); no schema/endpoint changes. The
// worker honours either alias for back-compat and falls back to the env regex if neither is set
// (transition window — operator removes the env injection in a fast-follow). UI persona-edit
// becomes the operator-facing toggle once the console adds it.
//
// This migration backfills the structure-role default — every agent whose role matches the
// regex gets persona.neverSleep=true, so existing behavior is preserved exactly. Nomik also
// keeps its alwaysOn:true (untouched, two keys → both read as never-sleep). New non-structure
// agents default to standby on (5 min idle), as before.

exports.up = async function (pool) {
  return pool.query(`
    UPDATE agent.agents
       SET persona = persona || jsonb_build_object('neverSleep', true)
     WHERE persona->>'neverSleep' IS NULL
       AND persona->>'role' ~* '(manager|orchestrator|principal|lead)';
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    UPDATE agent.agents
       SET persona = persona - 'neverSleep'
     WHERE persona->>'neverSleep' IS NOT NULL
       AND persona->>'role' ~* '(manager|orchestrator|principal|lead)';
  `);
};
