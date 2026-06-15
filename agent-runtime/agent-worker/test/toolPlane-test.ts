#!/usr/bin/env tsx
// Layer A — test:tool-count-cap. The capability-ceiling gate: every tier's EAGER tool projection
// must stay ≤25 (Anthropic's accuracy-drop threshold), the Tool Search Tool must be present + never
// deferred, ≥1 tool must stay eager (Anthropic 400s otherwise), and the long tail must actually
// defer. Locks tools/toolPlane.ts (selection) + ToolRegistry.toApiSchema (defer_loading emission).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eagerToolNames, EAGER_TOOL_CAP, type AgentKind } from '../src/eagerPolicy';
import { ToolRegistry } from '@nomik/agent-engine';
import { BUILT_IN_TOOLS, ToolSearchTool } from '../src/tools';
import type { Tool, ToolCtx, ToolResult } from '@nomik/agent-engine';

// The full surface an agent rides today: 11 in-process built-ins + the ~40 squad MCP tools.
// Mirror the squad MCP's exposed (bare) names so the cap test reflects production.
// ORACLE_AGENT-AS-ORACLE adds: query_oracle (fleet+oracle), connector_list + agent_describe
// (oracle-only — registered but only eager for oracle tier per SPECIALIST_EAGER/ORACLE_EAGER policy).
// AGENT-TOOL-PLANE.md Phase 2 renames: board_add_task→board_task_create etc., oracle_suggest_connector→
// connector_suggest, list_integrations→connector_binding_list, list_connector_catalog→connector_list,
// ask_oracle→query_oracle, board_share_artifact→board_artifact_share.
const SQUAD_TOOL_NAMES = [
  'channel_member_add', 'channel_archive', 'query_oracle', 'board_task_create', 'board_task_claim', 'board_task_get',
  'board_task_list', 'board_artifact_share', 'board_task_update', 'connector_binding_list', 'agent_describe', 'channel_create',
  'join_channel', 'knowledge_get', 'knowledge_gotcha_add', 'knowledge_list', 'knowledge_search', 'knowledge_skill_create',
  'memory_list', 'memory_promote', 'memory_record', 'memory_retire', 'memory_search', 'retro',
  'leave_channel', 'agent_list', 'connector_list', 'raise_hand',
  'channel_list', 'read_channel', 'read_thread', 'channel_member_remove', 'request_agent', 'request_approval', 'request_help',
  'resolve_approval', 'send_message', 'say', 'channel_policy_set', 'squad', 'start_pipeline', 'persona_update',
  'wake_agent', 'connector_suggest', 'workflow_get', 'workflow_run_inspect', 'workflow_list',
  'workflow_propose', 'workflow_run_resume', 'workflow_run',
  'goal_list', 'goal_get', 'goal_hub', // S5 — goal read tools (goal_list eager, get/hub deferred)
  'project_propose', // D-GOAL-7 — the agent's one goal write (deferred: rare, loads via Tool Search)
];
const stub = (name: string): Tool => ({
  name,
  description: `stub ${name}`,
  inputSchema: { type: 'object', properties: {} },
  async execute(_i: unknown, _c: ToolCtx): Promise<ToolResult> {
    return { content: [{ type: 'text', text: 'ok' }] };
  },
});

/** Build a registry mirroring a real session's surface for the given tier. */
function fullSurface(): ToolRegistry {
  const r = new ToolRegistry();
  r.registerAll([...BUILT_IN_TOOLS]);
  r.registerAll([...SQUAD_TOOL_NAMES].map(stub));
  r.register(ToolSearchTool); // engine adds this when deferring
  return r;
}

const KINDS: AgentKind[] = ['oracle', 'specialist'];

for (const kind of KINDS) {
  test(`tool-count-cap: ${kind} eager projection ≤ ${EAGER_TOOL_CAP}`, () => {
    const r = fullSurface();
    const names = r.list().map((t) => t.name);
    const eager = eagerToolNames(kind, names);
    assert.ok(
      eager.size <= EAGER_TOOL_CAP,
      `${kind} eager set is ${eager.size} (> ${EAGER_TOOL_CAP}): ${[...eager].join(', ')}`,
    );
  });

  test(`tool-count-cap: ${kind} keeps the Tool Search Tool eager + defers the tail`, () => {
    const r = fullSurface();
    const names = r.list().map((t) => t.name);
    const eager = eagerToolNames(kind, names);

    assert.ok(eager.has('tool_search'), 'tool_search must be eager');
    assert.ok(eager.size >= 1, 'at least one tool must stay eager (Anthropic 400s otherwise)');
    const deferredCount = names.length - eager.size;
    assert.ok(deferredCount > 0, 'the long tail must actually defer (else the cap is moot)');
  });

  test(`tool-count-cap: ${kind} toApiSchema emits defer_loading correctly`, () => {
    const r = fullSurface();
    const names = r.list().map((t) => t.name);
    const eager = eagerToolNames(kind, names);
    const schema = r.toApiSchema({ eager: (n) => eager.has(n) });

    const byName = (d: Record<string, unknown>) => String(d.name ?? d.type ?? '');
    for (const d of schema) {
      const name = byName(d);
      // Tool Search Tool — switched to BM25 variant 2026-05-31 (Phase 15 follow-up; better
      // semantic retrieval at scale per Anthropic's GA benchmarks). Either dated variant should
      // be treated as the search tool here — never deferred (Anthropic 400s if it is).
      const isToolSearch = d.type === 'tool_search_tool_bm25_20251119' || d.type === 'tool_search_tool_regex_20251119';
      if (isToolSearch) {
        assert.ok(!('defer_loading' in d), 'the Tool Search Tool must never be deferred');
      } else if (eager.has(name)) {
        assert.ok(!('defer_loading' in d), `${name} is eager — must not carry defer_loading`);
      } else {
        assert.equal(d.defer_loading, true, `${name} is deferred — must carry defer_loading:true`);
      }
    }
    // Exactly one cache_control breakpoint, and it lands on an eager entry (stable prefix).
    const cached = schema.filter((d) => 'cache_control' in d);
    assert.equal(cached.length, 0, 'no cacheTail passed → no breakpoint');
  });
}

test('tool-count-cap: omitting eager keeps every tool eager (pre-split behavior)', () => {
  const r = fullSurface();
  const schema = r.toApiSchema({ cacheTail: { type: 'ephemeral', ttl: '1h' } });
  assert.equal(schema.length, r.size());
  assert.ok(!schema.some((d) => 'defer_loading' in d), 'no eager predicate → nothing deferred');
  const cached = schema.filter((d) => 'cache_control' in d);
  assert.equal(cached.length, 1, 'exactly one cache breakpoint on the last tool');
});

// ── tool-plane-isolation (parity-respecting: ASK-23) ──────────────────────────────────────────
// Full parity means both tiers may HOLD every tool — there is no hard "Nomik has no bash" fence
// (that spec gate contradicted the locked parity canon). The real plane distinction is the EAGER
// projection. ORACLE_AGENT-AS-ORACLE D-WARD-4: the oracle surfaces (connector_list,
// agent_describe, connector_suggest) are Nomik-eager; the fleet's capability-discovery
// primitive (query_oracle) is fleet-eager; the shared surface (built-ins + collab hot-set + Tool
// Search) is eager for BOTH.
test('tool-plane-isolation: oracle surfaces are eager for oracle, never for specialist', () => {
  const names = [
    ...BUILT_IN_TOOLS.map((t) => t.name), 'tool_search',
    'query_oracle',
    'connector_suggest', 'connector_list', 'agent_describe', 'channel_list',
    'send_message', 'read_channel',
    // Pad past EAGER_TOOL_CAP so the PROJECTION runs: at-or-under the cap the policy now
    // passes the whole surface through (small-surface hosts — engine-package extraction);
    // the isolation contract under test only applies to an over-cap surface like the real
    // fleet's (~50-60 tools).
    ...Array.from({ length: 24 }, (_, i) => `deferred_mcp_tool_${String(i)}`),
  ];
  const oracleEager = eagerToolNames('oracle', names);
  const specialistEager = eagerToolNames('specialist', names);

  for (const oracleTool of ['connector_suggest', 'connector_list', 'agent_describe', 'channel_list']) {
    assert.ok(oracleEager.has(oracleTool), `oracle should surface ${oracleTool} eager (oracle data surface)`);
    assert.ok(!specialistEager.has(oracleTool), `specialist must NOT surface ${oracleTool} eager (D-WARD-4 — Oracle's job)`);
  }
  // D-WARD-2: query_oracle is the specialist's single capability-discovery primitive.
  assert.ok(specialistEager.has('query_oracle'), 'specialist must surface query_oracle eager (D-WARD-2)');
  assert.ok(!oracleEager.has('query_oracle'), 'oracle must NOT have query_oracle eager (the Oracle does not consult itself)');

  // Parity: the shared surface stays eager for BOTH kinds.
  for (const shared of ['Read', 'Bash', 'Edit', 'send_message', 'read_channel', 'tool_search']) {
    assert.ok(oracleEager.has(shared), `${shared} must be eager on oracle`);
    assert.ok(specialistEager.has(shared), `${shared} must be eager on specialist (parity)`);
  }
});

test('tool-count-cap: cache breakpoint lands on the LAST EAGER tool when deferring', () => {
  const r = fullSurface();
  const names = r.list().map((t) => t.name);
  const eager = eagerToolNames('specialist', names);
  const schema = r.toApiSchema({ cacheTail: { type: 'ephemeral', ttl: '1h' }, eager: (n) => eager.has(n) });
  const cachedIdx = schema.findIndex((d) => 'cache_control' in d);
  assert.ok(cachedIdx >= 0, 'a breakpoint must exist');
  // Everything at/after the breakpoint+1 that is deferred must come AFTER all eager entries.
  const eagerCount = schema.filter((d) => !('defer_loading' in d)).length;
  assert.equal(cachedIdx, eagerCount - 1, 'breakpoint is on the last eager entry');
});
