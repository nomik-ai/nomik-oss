#!/usr/bin/env node
// WS7 §2.2 — capability/parity registry acceptance test.
//
// The registry (`@nomik/platform/capabilities`) is the single source of truth
// for action primitives, projected to THREE surfaces: webapp UI permissions,
// the Oracle's MCP tools, scoped agent MCP tools. This test pins:
//
//   1. Catalog shape — every row passes the zod schema + the `satisfies`
//      compile-time clause (so a malformed row would fail to compile, but
//      we re-validate at runtime to catch any drift via untyped JSON ingest).
//   2. WS7 primitives present — the 15 new IDs the spec calls out (agent.*,
//      squad.*, member_context.*) are in the catalog with the right
//      area/gateClass invariants.
//   3. human-only invariant — `humanOnly: true` rows must NOT list 'oracle'
//      or 'agent' in `actors`. The floor is STRUCTURAL: an agent can never
//      execute a human-only primitive because the projection won't expose
//      it as a tool (D4/D16).
//   4. Projection — listPrimitivesForSurface('ui'|'oracle'|'agent') returns
//      non-empty sets; every projected ID resolves back via getPrimitiveMeta.
//   5. Cross-surface count — at least 10 'oracle' surface IDs (the Oracle
//      gets a real toolset, not just one tool).
//   6. Member-context tool gating — `update_model`/`assemble_starter`/`nudge`
//      project to `oracle` ONLY (no agent or human path); `get_other` is
//      owner-role.
//
// Usage: pnpm --filter @nomik/platform run test:capability-registry

import {
  PRIMITIVES,
  PrimitivesCatalogSchema,
  PrimitiveMetaSchema,
  getPrimitiveMeta,
  listPrimitivesForSurface,
  listPrimitivesForActor
} from '../dist/capabilities/index.js';

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

// ── 1. Catalog shape ─────────────────────────────────────────────────────
console.log('── Catalog shape ────────────────────────────────────────────────');
const catalog = PrimitivesCatalogSchema.safeParse(PRIMITIVES);
check('PRIMITIVES catalog validates via PrimitivesCatalogSchema', catalog.success,
  catalog.success ? '' : catalog.error?.issues?.slice(0, 3));

let perEntryOk = true;
const offenders = [];
for (const [id, meta] of Object.entries(PRIMITIVES)) {
  const r = PrimitiveMetaSchema.safeParse(meta);
  if (!r.success) { perEntryOk = false; offenders.push({ id, err: r.error.issues }); }
}
check('every PRIMITIVES entry passes PrimitiveMetaSchema', perEntryOk, offenders.slice(0, 3));

// ── 2. WS7 primitives present ────────────────────────────────────────────
console.log('\n── WS7 primitives present ──────────────────────────────────────');
const ws7Ids = [
  'agent.create', 'agent.configure', 'agent.retire',
  'agent.start', 'agent.stop', 'agent.wake',
  'squad.create', 'squad.update', 'squad.delete',
  'member_context.get_own', 'member_context.get_other',
  'member_context.update_prefs', 'member_context.update_model',
  'member_context.assemble_starter', 'member_context.nudge'
];
for (const id of ws7Ids) {
  check(`PRIMITIVES['${id}'] present`, id in PRIMITIVES);
}

// agent.create/configure/retire are Org-change (approval gateClass).
check("'agent.create' is gateClass='approval' (Org-change)",
  getPrimitiveMeta('agent.create').gateClass === 'approval');
check("'agent.retire' is gateClass='approval' (Org-change)",
  getPrimitiveMeta('agent.retire').gateClass === 'approval');

// member_context.get_other is owner-role (governance floor).
check("'member_context.get_other' minRole='owner' (governance floor)",
  getPrimitiveMeta('member_context.get_other').minRole === 'owner');

// ── 3. human-only structural invariant ───────────────────────────────────
console.log('\n── human-only structural invariant ─────────────────────────────');
for (const [id, meta] of Object.entries(PRIMITIVES)) {
  if (!meta.humanOnly) continue;
  const actors = meta.actors ?? [];
  const noOracle = !actors.includes('oracle');
  const noAgent = !actors.includes('agent');
  check(`humanOnly '${id}' has NO 'oracle' actor (D16 floor)`, noOracle);
  check(`humanOnly '${id}' has NO 'agent' actor (D4 floor)`, noAgent);
}

// ── 4. Projection ────────────────────────────────────────────────────────
console.log('\n── Surface + actor projection ──────────────────────────────────');
const uiIds = listPrimitivesForSurface('ui');
const oracleIds = listPrimitivesForSurface('oracle');
const agentIds = listPrimitivesForSurface('agent');
check(`UI surface non-empty (got ${uiIds.length})`, uiIds.length > 0);
check(`Nomik surface non-empty (got ${oracleIds.length})`, oracleIds.length > 0);
check(`agent surface non-empty (got ${agentIds.length})`, agentIds.length > 0);

for (const id of [...uiIds, ...oracleIds, ...agentIds]) {
  if (!(id in PRIMITIVES)) {
    check(`projected id '${id}' resolves via getPrimitiveMeta`, false);
  }
}
check('every projected id resolves via getPrimitiveMeta', true);

const humanIds = listPrimitivesForActor('human');
const oracleActorIds = listPrimitivesForActor('oracle');
const agentActorIds = listPrimitivesForActor('agent');
check(`human actor non-empty (got ${humanIds.length})`, humanIds.length > 0);
check(`oracle actor non-empty (got ${oracleActorIds.length})`, oracleActorIds.length > 0);
check(`agent actor non-empty (got ${agentActorIds.length})`, agentActorIds.length > 0);

// ── 5. Nomik toolset breadth ────────────────────────────────────────────
console.log('\n── Nomik toolset breadth ──────────────────────────────────────');
check(`Nomik surface has ≥10 primitives (got ${oracleIds.length}) — real parity, not token`,
  oracleIds.length >= 10);

// ── 6. Member-context tool gating ────────────────────────────────────────
console.log('\n── Member-context tool gating ──────────────────────────────────');
const oracleOnlyIds = ['member_context.update_model', 'member_context.assemble_starter', 'member_context.nudge'];
for (const id of oracleOnlyIds) {
  const meta = getPrimitiveMeta(id);
  const actors = meta.actors ?? [];
  check(`'${id}' actors = ['oracle'] only (no human / no agent)`,
    actors.length === 1 && actors[0] === 'oracle',
    JSON.stringify(actors));
  const surface = meta.surface ?? [];
  check(`'${id}' surface = ['oracle'] only (no UI / no agent MCP)`,
    surface.length === 1 && surface[0] === 'oracle',
    JSON.stringify(surface));
}

// member_context.get_own + update_prefs DO project to UI (member self-service).
check("'member_context.get_own' projects to UI", (getPrimitiveMeta('member_context.get_own').surface ?? []).includes('ui'));
check("'member_context.update_prefs' projects to UI", (getPrimitiveMeta('member_context.update_prefs').surface ?? []).includes('ui'));

// agent.start/stop/wake DO project to the specialist surface (cross-agent lifecycle).
// ORACLE-UNIFICATION P2 renamed the surface taxonomy ['ui','warden','agent'] →
// ['ui','oracle','specialist'] — see SURFACES in src/capabilities/index.ts.
for (const id of ['agent.start', 'agent.stop', 'agent.wake']) {
  check(`'${id}' projects to specialist surface (cross-agent lifecycle)`,
    (getPrimitiveMeta(id).surface ?? []).includes('specialist'));
}

if (failures > 0) {
  console.error(`\n❌ capability-registry FAILED: ${failures} assertion(s) did not hold`);
  process.exit(1);
}
console.log(`\n✅ capability registry holds: ${Object.keys(PRIMITIVES).length} primitives, 3-surface projection sound, human-only floor structural`);
