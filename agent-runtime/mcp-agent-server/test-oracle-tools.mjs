#!/usr/bin/env node
// oracle-tools.js contract test — ORACLE_AGENT-AS-ORACLE D-WARD-1..3.
//
// Locks the pure projections the new MCP tools depend on:
//   - tier→eager mirror (must match agent-worker/src/tools/toolPlane.ts; the
//     CI gate test:toolplane-mirror-sync verifies the hash; here we assert the
//     local shape so a typo in oracle-tools is caught fast).
//   - catalog projection (workspaces-api response → cache shape).
//   - catalog filter (case-insensitive substring on kind+displayName).
//   - query_oracle envelope (topic whitelist + structured payload).
//   - agent_describe join (registry entry × tier → flat description).
//
// Run: node test-oracle-tools.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KIND_EAGER,
  computeKindEagerNames,
  projectCatalog,
  filterCatalog,
  resolveAliasInCatalog,
  QUERY_ORACLE_TOPICS,
  buildQueryOracleMessage,
  projectAgentDescription,
  resolveOracleTarget,
} from './oracle-tools.js';

// ── tier → eager-tool mirror (D-WARD-1) ──────────────────────────────────────

test('KIND_EAGER: ALWAYS includes Tool Search Tool (must never defer)', () => {
  assert.ok(KIND_EAGER.ALWAYS.includes('tool_search'), 'tool_search must be eager — Anthropic accuracy gate');
});

test('KIND_EAGER: ORACLE_AGENT carries the 3 oracle data surfaces', () => {
  for (const t of ['connector_suggest', 'connector_list', 'agent_describe']) {
    assert.ok(KIND_EAGER.ORACLE.includes(t), `ORACLE_AGENT tier must include ${t}`);
  }
});

test('KIND_EAGER: FLEET carries query_oracle + serve (capability primitive + service-expose primitive)', () => {
  assert.deepEqual([...KIND_EAGER.SPECIALIST], ['query_oracle', 'app_serve'], 'D-WARD-2 + AGENT-PREVIEW-AND-SERVICE-EXPOSURE: fleet carries query_oracle (discovery) and app_serve (preview/host)');
});

test('computeKindEagerNames: oracle gets oracle surfaces, specialist gets query_oracle', () => {
  const w = computeKindEagerNames('oracle');
  const f = computeKindEagerNames('specialist');
  // Oracle surfaces
  for (const t of ['connector_suggest', 'connector_list', 'agent_describe']) {
    assert.ok(w.has(t), `oracle must surface ${t}`);
    assert.ok(!f.has(t), `specialist must NOT surface ${t}`);
  }
  // query_oracle
  assert.ok(f.has('query_oracle'), 'specialist must surface query_oracle');
  assert.ok(!w.has('query_oracle'), 'oracle must NOT surface query_oracle (the Oracle does not consult itself)');
  // Shared
  for (const t of ['send_message', 'read_channel', 'tool_search', 'Read', 'Bash']) {
    assert.ok(w.has(t) && f.has(t), `${t} must be eager on BOTH kinds (parity)`);
  }
});

test('computeKindEagerNames: stays within EAGER_TOOL_CAP=36 for both kinds (canonical: agent-worker/src/eagerPolicy.ts:89 — bumped 35→36 to seat widget_post in the oracle eager set; the mirror-sync gate keeps the sets aligned. Bump this number TOGETHER with the canonical cap — it drifted to 35 here while the cap moved to 36, which is why the oracle set [now 36] failed.)', () => {
  assert.ok(computeKindEagerNames('oracle').size <= 36, 'oracle eager set must fit cap (EAGER_TOOL_CAP=36)');
  assert.ok(computeKindEagerNames('specialist').size <= 36, 'specialist eager set must fit cap (EAGER_TOOL_CAP=36)');
});

// ── connector catalog projection (D-WARD-3) ─────────────────────────────────

test('projectCatalog: empty array → empty Map', () => {
  const m = projectCatalog([]);
  assert.equal(m.size, 0);
});

test('projectCatalog: non-array → empty Map (defensive)', () => {
  assert.equal(projectCatalog(null).size, 0);
  assert.equal(projectCatalog(undefined).size, 0);
  assert.equal(projectCatalog('nope').size, 0);
});

test('projectCatalog: maps kind → {displayName, defaultMode, authModes, inbound, binding}', () => {
  const m = projectCatalog([
    { kind: 'stripe', displayName: 'Stripe', authModes: ['oauth'], configured: true, inbound: false },
    { kind: 'anthropic', displayName: 'Anthropic Claude', authModes: ['api_key'], configured: false, inbound: false },
  ]);
  assert.equal(m.size, 2);
  const stripe = m.get('stripe');
  assert.equal(stripe.displayName, 'Stripe');
  assert.equal(stripe.defaultMode, 'oauth');
  assert.deepEqual(stripe.authModes, ['oauth']);
  assert.equal(stripe.inbound, false);
  // Phase 1 — `configured` is intentionally NOT projected (operator-confusing
  // alias for "deployment has OAuth env vars"). `binding` is the truth.
  assert.equal(stripe.configured, undefined);
  assert.equal(stripe.binding, null, 'no bindings passed → binding is null');
  const anth = m.get('anthropic');
  assert.equal(anth.defaultMode, 'api_key');
  assert.equal(anth.binding, null);
});

test('projectCatalog: joins bindings by kind → binding.{status,authMode,connectedAt,lastUsedAt}', () => {
  const m = projectCatalog(
    [
      { kind: 'stripe', displayName: 'Stripe', authModes: ['oauth'] },
      { kind: 'slack', displayName: 'Slack', authModes: ['oauth'] },
      { kind: 'unbound', displayName: 'Nope', authModes: ['oauth'] },
    ],
    [
      { kind: 'stripe', status: 'active', auth_mode: 'oauth', created_at: '2026-01-01T00:00:00Z', last_used_at: '2026-05-31T00:00:00Z' },
      { kind: 'slack', status: 'broken', auth_mode: 'oauth', created_at: '2026-04-01T00:00:00Z', last_used_at: null },
    ],
  );
  assert.deepEqual(m.get('stripe').binding, {
    status: 'active', authMode: 'oauth',
    connectedAt: '2026-01-01T00:00:00Z', lastUsedAt: '2026-05-31T00:00:00Z',
  });
  assert.equal(m.get('slack').binding.status, 'broken');
  assert.equal(m.get('unbound').binding, null, 'no binding for this kind → null');
});

test('projectCatalog: multiple bindings same kind → prefer status=active', () => {
  const m = projectCatalog(
    [{ kind: 'google_workspace', displayName: 'Google Workspace', authModes: ['oauth', 'google_dwd'] }],
    [
      { kind: 'google_workspace', status: 'revoked', auth_mode: 'oauth' },
      { kind: 'google_workspace', status: 'active', auth_mode: 'google_dwd' },
    ],
  );
  assert.equal(m.get('google_workspace').binding.status, 'active');
  assert.equal(m.get('google_workspace').binding.authMode, 'google_dwd');
});

test('projectCatalog: malformed bindings arg degrades to binding:null', () => {
  const m1 = projectCatalog([{ kind: 'stripe', displayName: 'Stripe' }], null);
  const m2 = projectCatalog([{ kind: 'stripe', displayName: 'Stripe' }], 'nope');
  assert.equal(m1.get('stripe').binding, null);
  assert.equal(m2.get('stripe').binding, null);
});

// ── Phase 3 — capabilities + aliases ────────────────────────────────────────

// CONNECTOR-PLANE-V2 §5 — synonyms ride on each catalog row so the ranker can match
// intent-phrasings ("customer") to capability tags ("crm") without a transformer runtime.
test('projectCatalog: surfaces synonyms inline (defaults to [])', () => {
  const m = projectCatalog([
    { kind: 'hubspot', displayName: 'HubSpot', authModes: ['oauth'], capabilities: ['crm'], synonyms: ['customer', 'contact', 'lead', 'salesforce'] },
    { kind: 'plain', displayName: 'Plain', authModes: ['api_key'] },
  ]);
  assert.deepEqual(m.get('hubspot').synonyms, ['customer', 'contact', 'lead', 'salesforce']);
  assert.deepEqual(m.get('plain').synonyms, []);
});

test('projectCatalog: surfaces capabilities + aliases inline (defaults to []) ', () => {
  const m = projectCatalog([
    { kind: 'google_workspace', displayName: 'Google Workspace', authModes: ['oauth'], capabilities: ['email', 'calendar', 'cloud_storage'], aliases: ['gmail', 'gcal'] },
    { kind: 'no_caps', displayName: 'No Caps', authModes: ['oauth'] },
  ]);
  assert.deepEqual(m.get('google_workspace').capabilities, ['email', 'calendar', 'cloud_storage']);
  assert.deepEqual(m.get('google_workspace').aliases, ['gmail', 'gcal']);
  assert.deepEqual(m.get('no_caps').capabilities, []);
  assert.deepEqual(m.get('no_caps').aliases, []);
});

test('resolveAliasInCatalog: canonical kind passes through unchanged', () => {
  const m = projectCatalog([{ kind: 'stripe', displayName: 'Stripe', authModes: ['oauth'] }]);
  assert.deepEqual(resolveAliasInCatalog('stripe', m), { kind: 'stripe', resolvedFromAlias: null });
});

test('resolveAliasInCatalog: alias resolves to canonical kind with provenance', () => {
  const m = projectCatalog([
    { kind: 'google_workspace', displayName: 'Google Workspace', authModes: ['oauth'], aliases: ['gmail', 'gcal', 'gdrive'] },
  ]);
  assert.deepEqual(resolveAliasInCatalog('gmail', m), { kind: 'google_workspace', resolvedFromAlias: 'gmail' });
  assert.deepEqual(resolveAliasInCatalog('GCAL', m), { kind: 'google_workspace', resolvedFromAlias: 'gcal' }, 'case-insensitive');
  assert.deepEqual(resolveAliasInCatalog('  gdrive  ', m), { kind: 'google_workspace', resolvedFromAlias: 'gdrive' }, 'trims whitespace');
});

test('resolveAliasInCatalog: unknown input → null (caller surfaces unknown-kind error)', () => {
  const m = projectCatalog([{ kind: 'stripe', displayName: 'Stripe', authModes: ['oauth'] }]);
  assert.equal(resolveAliasInCatalog('nope', m), null);
  assert.equal(resolveAliasInCatalog('', m), null);
  assert.equal(resolveAliasInCatalog('   ', m), null);
});

test('projectCatalog: missing authModes falls back to "oauth"', () => {
  const m = projectCatalog([{ kind: 'mystery', displayName: 'Mystery' }]);
  assert.equal(m.get('mystery').defaultMode, 'oauth');
  assert.deepEqual(m.get('mystery').authModes, []);
});

test('projectCatalog: entries missing kind are dropped', () => {
  const m = projectCatalog([{ displayName: 'No Kind' }, { kind: 'stripe', displayName: 'Stripe' }]);
  assert.equal(m.size, 1);
  assert.ok(m.has('stripe'));
});

// ── filterCatalog ───────────────────────────────────────────────────────────

const sampleCatalog = projectCatalog([
  { kind: 'stripe', displayName: 'Stripe', authModes: ['oauth'] },
  { kind: 'plaid', displayName: 'Plaid (banking)', authModes: ['api_key'] },
  { kind: 'github', displayName: 'GitHub', authModes: ['oauth'] },
]);

test('filterCatalog: empty filter returns all', () => {
  assert.equal(filterCatalog(sampleCatalog, '').length, 3);
  assert.equal(filterCatalog(sampleCatalog, undefined).length, 3);
  assert.equal(filterCatalog(sampleCatalog, null).length, 3);
});

test('filterCatalog: matches by kind (case-insensitive)', () => {
  const r = filterCatalog(sampleCatalog, 'STRIPE');
  assert.equal(r.length, 1);
  assert.equal(r[0].kind, 'stripe');
});

test('filterCatalog: matches by displayName substring', () => {
  const r = filterCatalog(sampleCatalog, 'banking');
  assert.equal(r.length, 1);
  assert.equal(r[0].kind, 'plaid');
});

test('filterCatalog: no match → empty array', () => {
  assert.equal(filterCatalog(sampleCatalog, 'salesforce').length, 0);
});

// ── query_oracle envelope (D-WARD-2) ──────────────────────────────────────────

test('buildQueryOracleMessage: QUERY_ORACLE_TOPICS is the canonical whitelist', () => {
  assert.deepEqual([...QUERY_ORACLE_TOPICS], ['capability', 'connector', 'agent', 'workflow']);
});

test('buildQueryOracleMessage: missing question → ok:false', () => {
  const r = buildQueryOracleMessage({ question: '', topic: 'capability', askerAgentId: 'a', askerAlias: 'cfo', askerChannelId: 'channel.global' });
  assert.equal(r.ok, false);
  assert.match(r.error, /question/);
});

test('buildQueryOracleMessage: bad topic → ok:false', () => {
  const r = buildQueryOracleMessage({ question: 'X', topic: 'invalid', askerAgentId: 'a', askerAlias: 'cfo', askerChannelId: 'c' });
  assert.equal(r.ok, false);
  assert.match(r.error, /topic/);
});

test('buildQueryOracleMessage: valid input → ok:true with structured envelope', () => {
  const r = buildQueryOracleMessage({
    question: 'Is Stripe connected?',
    topic: 'connector',
    askerAgentId: 'a-cfo',
    askerAlias: 'cfo',
    askerChannelId: 'channel.exec',
  });
  assert.equal(r.ok, true);
  // Human-readable header so Oracle's prompt branches on `[query_oracle]`.
  assert.match(r.message, /^\[query_oracle\] @cfo \(topic: connector\): Is Stripe connected\?/);
  // JSON envelope tail so Nomik can parse without re-reading prose.
  assert.match(r.message, /<!-- envelope: \{.*"topic":"connector".*\} -->/);
  assert.equal(r.envelope.topic, 'connector');
  assert.equal(r.envelope.askerAgentId, 'a-cfo');
  assert.equal(r.envelope.askerChannelId, 'channel.exec');
});

// ── agent_describe projection (D-WARD-1) ────────────────────────────────────

// Mock the full registered surface so the test asserts the eager/deferred split
// against a realistic surface. Order doesn't matter — the projection sorts.
const ALL_TOOLS = [
  // ALWAYS_EAGER (14)
  'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep',
  'Bash', 'BashOutput', 'KillShell', 'TodoWrite', 'Agent',
  'tool_search', 'web_search', 'web_fetch',
  // HOT_COLLAB (10 — Phase 2: memory_search + knowledge_search both promoted per the
  // STRICT private/team split in AGENT-TOOL-PLANE.md §3.10–§3.12)
  'send_message', 'read_channel', 'read_thread', 'agent_list',
  'board_task_claim', 'board_task_create', 'board_task_update', 'request_approval',
  'memory_search', 'knowledge_search',
  // SPECIALIST_EAGER (1) — only fleet sees it eager
  'query_oracle',
  // ORACLE_EAGER (3) — only oracle sees it eager
  'connector_suggest', 'connector_list', 'agent_describe',
  // Deferred long-tail (~14)
  'board_task_list', 'board_task_get',
  'memory_record', 'memory_promote', 'memory_list', 'memory_retire',
  'knowledge_skill_create', 'knowledge_get', 'knowledge_list', 'knowledge_gotcha_add',
  'retro',
  'workflow_list', 'workflow_propose', 'workflow_run',
  'channel_create', 'channel_member_add', 'request_help', 'request_agent',
];

test('projectAgentDescription: missing entry → null', () => {
  assert.equal(projectAgentDescription('id', null, () => 'x', ALL_TOOLS), null);
});

test('projectAgentDescription: fleet entry yields fleet eager set + query_oracle', () => {
  const entry = { agentId: 'a', kind: 'specialist', persona: { name: 'Devin', role: 'dev' }, standby: false };
  const d = projectAgentDescription('a', entry, () => 'devin', ALL_TOOLS);
  assert.equal(d.id, 'a');
  assert.equal(d.alias, 'devin');
  assert.equal(d.kind, 'specialist');
  assert.equal(d.status, 'active');
  assert.deepEqual(d.persona, { name: 'Devin', role: 'dev' });
  assert.ok(d.eagerTools.includes('query_oracle'), 'fleet description must include query_oracle');
  assert.ok(!d.eagerTools.includes('connector_suggest'), 'fleet must NOT have connector_suggest eager');
  // The 3 Oracle-only oracle tools are registered surface but not eager for fleet → deferred.
  assert.ok(d.deferredTools.includes('connector_suggest'), 'fleet describe must list connector_suggest as deferred');
  assert.ok(d.deferredTools.includes('connector_list'), 'fleet describe must list connector_list as deferred');
  assert.ok(d.deferredTools.includes('agent_describe'), 'fleet describe must list agent_describe as deferred');
});

test('projectAgentDescription: oracle entry yields oracle eager set + query_oracle deferred', () => {
  const entry = { agentId: 'w', kind: 'oracle', persona: { name: 'Nomik' }, standby: false };
  const d = projectAgentDescription('w', entry, () => 'oracle', ALL_TOOLS);
  assert.equal(d.kind, 'oracle');
  for (const t of ['connector_suggest', 'connector_list', 'agent_describe']) {
    assert.ok(d.eagerTools.includes(t), `oracle description must include ${t}`);
  }
  assert.ok(!d.eagerTools.includes('query_oracle'), 'oracle must NOT have query_oracle eager');
  assert.ok(d.deferredTools.includes('query_oracle'), 'oracle describe must list query_oracle as deferred');
});

test('projectAgentDescription: eager + deferred sets partition the surface (no overlap, no gaps)', () => {
  const entry = { agentId: 'a', kind: 'specialist', persona: {}, standby: false };
  const d = projectAgentDescription('a', entry, () => 'a', ALL_TOOLS);
  const eagerSet = new Set(d.eagerTools);
  const deferredSet = new Set(d.deferredTools);
  // No tool in both sets.
  for (const t of d.eagerTools) assert.ok(!deferredSet.has(t), `${t} must not appear in both eager and deferred`);
  // Every registered tool is in exactly one set.
  for (const t of ALL_TOOLS) {
    assert.ok(eagerSet.has(t) || deferredSet.has(t), `${t} must appear in eager or deferred`);
  }
  // Sum matches registered surface (deduped).
  assert.equal(d.eagerTools.length + d.deferredTools.length, new Set(ALL_TOOLS).size);
});

test('projectAgentDescription: deferredTools is sorted + deduped', () => {
  const entry = { agentId: 'a', kind: 'specialist', persona: {}, standby: false };
  // Duplicate intentionally — projection must dedupe. Use a genuinely-deferred tool: TodoWrite was
  // demoted to deferred (Phase 9, Task family canonical). (memory_record is now EAGER — promoted to
  // HOT_COLLAB per P-CAPTURE — so it no longer lands in deferredTools.)
  const d = projectAgentDescription('a', entry, () => 'a', [...ALL_TOOLS, 'TodoWrite', 'TodoWrite']);
  const sorted = [...d.deferredTools].sort();
  assert.deepEqual(d.deferredTools, sorted, 'deferredTools must be sorted');
  assert.equal(d.deferredTools.filter((t) => t === 'TodoWrite').length, 1, 'duplicates collapse');
});

test('projectAgentDescription: standby flag → status "standby"', () => {
  const entry = { agentId: 'a', kind: 'specialist', persona: {}, standby: true };
  assert.equal(projectAgentDescription('a', entry, () => 'a', ALL_TOOLS).status, 'standby');
});

test('projectAgentDescription: missing kind defaults to specialist', () => {
  const entry = { agentId: 'a', persona: {}, standby: false };
  const d = projectAgentDescription('a', entry, () => 'a', ALL_TOOLS);
  assert.equal(d.kind, 'specialist');
});

// ORACLE-UNIFICATION P4: legacy-tier shim removed (heartbeat writes `kind` only).

test('projectAgentDescription: empty allRegisteredTools yields empty sets', () => {
  const entry = { agentId: 'a', kind: 'specialist', persona: {}, standby: false };
  const d = projectAgentDescription('a', entry, () => 'a', []);
  assert.deepEqual(d.eagerTools, []);
  assert.deepEqual(d.deferredTools, []);
});

// ── resolveOracleTarget (INC-2026-06-11) — query_oracle must wake the REAL oracle, not 'oracle' ──
test('resolveOracleTarget: returns the kind=oracle agent id (NOT the literal "oracle" subject)', () => {
  const reg = new Map([
    ['fe-id-123', { kind: 'specialist', persona: { name: 'Frontend Eng' } }],
    ['nomik-id-456', { kind: 'oracle', persona: { name: 'Nomik' } }],
  ]);
  // The bug this guards: delivering to 'oracle' lands on a dead inbox subject (the oracle worker
  // consumes inbox.<its-real-id>), so the cascade silently never wakes Nomik.
  assert.equal(resolveOracleTarget(reg), 'nomik-id-456');
  assert.notEqual(resolveOracleTarget(reg), 'oracle');
});

test('resolveOracleTarget: undefined when no oracle is registered (caller falls back, never silently dead)', () => {
  const reg = new Map([['fe-id', { kind: 'specialist' }], ['be-id', { kind: 'specialist' }]]);
  assert.equal(resolveOracleTarget(reg), undefined);
});

test('resolveOracleTarget: defensive on null/undefined/non-iterable input', () => {
  assert.equal(resolveOracleTarget(null), undefined);
  assert.equal(resolveOracleTarget(undefined), undefined);
  assert.equal(resolveOracleTarget({}), undefined);
});
