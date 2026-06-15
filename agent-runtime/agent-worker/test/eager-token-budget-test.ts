#!/usr/bin/env tsx
// Layer A — test:eager-token-budget. Sum of tool DESCRIPTION tokens across the eager projection
// must stay under EAGER_TOOL_BUDGET_TOK. The count cap (EAGER_TOOL_CAP, ≤28) misses the actual
// cost driver — a single tool with a 500-token description costs more cache prefix than 3 tools
// with 100-token descriptions. This gate catches verbose tool authoring at PR time, BEFORE the
// fleet's prompt-cache cost grows and model tool-selection accuracy drifts. See AGENT-TOOL-PLANE.md
// §3.15 + CONTRIBUTING-A-TOOL.md §3.4.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  eagerToolNames, EAGER_TOOL_CAP, EAGER_TOOL_BUDGET_TOK, estimateToolDescriptionTokens,
  type AgentKind,
} from '../src/eagerPolicy';
import { ToolRegistry } from '@nomik/agent-engine';
import { BUILT_IN_TOOLS, ToolSearchTool } from '../src/tools';
import type { Tool, ToolCtx, ToolResult } from '@nomik/agent-engine';

// Mirror the full surface fixture from toolPlane-test.ts (post-Phase 2/3 names). Squad MCP tool
// names live as descriptions of varying length — to test the budget realistically we mint stub tools
// with a representative description length (~150 chars ≈ 38 tokens; close to the live mcp-agent-server
// description length distribution).
const REPRESENTATIVE_DESC = 'A representative tool description that approximates the length of typical squad MCP tool descriptions for the eager projection token-budget CI gate.';

const SQUAD_TOOL_NAMES = [
  'channel_member_add', 'channel_archive', 'query_oracle', 'board_task_create', 'board_task_claim',
  'board_task_get', 'board_task_list', 'board_artifact_share', 'board_task_update',
  'connector_binding_list', 'agent_describe', 'channel_create', 'channel_list', 'channel_member_remove',
  'join_channel', 'leave_channel', 'channel_policy_set', 'persona_update',
  'knowledge_get', 'knowledge_gotcha_add', 'knowledge_list', 'knowledge_search', 'knowledge_skill_create',
  'memory_list', 'memory_promote', 'memory_record', 'memory_retire', 'memory_search', 'retro',
  'agent_list', 'connector_list', 'raise_hand',
  'read_channel', 'read_thread', 'request_agent', 'request_approval', 'request_help',
  'resolve_approval', 'send_message', 'say', 'squad', 'start_pipeline',
  'wake_agent', 'connector_suggest', 'workflow_get', 'workflow_run_inspect', 'workflow_list',
  'workflow_propose', 'workflow_run_resume', 'workflow_run',
  'skill_list', 'skill_load',
];
const stub = (name: string, desc = REPRESENTATIVE_DESC): Tool => ({
  name,
  description: desc,
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async execute(_i: unknown, _c: ToolCtx): Promise<ToolResult> {
    return { content: [{ type: 'text', text: 'ok' }] };
  },
});

function fullSurface(): ToolRegistry {
  const r = new ToolRegistry();
  r.registerAll([...BUILT_IN_TOOLS]);
  r.registerAll([...SQUAD_TOOL_NAMES].map((n) => stub(n)));
  r.register(ToolSearchTool);
  return r;
}

const KINDS: AgentKind[] = ['oracle', 'specialist'];

for (const kind of KINDS) {
  test(`eager-token-budget: ${kind} description tokens ≤ ${EAGER_TOOL_BUDGET_TOK}`, () => {
    const r = fullSurface();
    const names = r.list().map((t) => t.name);
    const eager = eagerToolNames(kind, names);
    const total = r.list()
      .filter((t) => eager.has(t.name))
      .reduce((sum, t) => sum + estimateToolDescriptionTokens(t.description), 0);
    assert.ok(
      total <= EAGER_TOOL_BUDGET_TOK,
      `${kind} eager description tokens: ${total} > budget ${EAGER_TOOL_BUDGET_TOK}. ` +
        `Trim descriptions or bump EAGER_TOOL_BUDGET_TOK with rationale.`,
    );
  });
}

test('eager-token-budget: per-tool description ≤200 tokens (CONTRIBUTING-A-TOOL.md §3.4)', () => {
  // CONTRIBUTING-A-TOOL.md §3.4 hard target: 200 tokens per tool description. Post-deep-audit
  // trim pass: every worker built-in is at or under 200 (app_serve trimmed 369→163; bind-validation
  // + CORS preview-origin guidance kept, prose tightened). Every squad MCP tool also under 200
  // (send_message 383→172; board_task_create 260→~170; persona_update 239→~170 in mcp-agent-server).
  // The cap is strict — new tools that exceed it fail CI and must trim or push detail to references.
  const PER_TOOL_CAP = 200;
  const r = fullSurface();
  const offenders = r.list()
    .map((t) => ({ name: t.name, tok: estimateToolDescriptionTokens(t.description) }))
    .filter((x) => x.tok > PER_TOOL_CAP);
  assert.equal(
    offenders.length, 0,
    `Tools over ${PER_TOOL_CAP}-token description budget: ${offenders.map((o) => `${o.name}=${o.tok}`).join(', ')}. ` +
      'Trim the description (the model reads it on EVERY decision turn for eager tools).',
  );
});

test('eager-token-budget: every Tool has all 4 annotations (Phase 5 contract)', () => {
  const r = fullSurface();
  const missing = r.list().filter((t) => {
    const a = t.annotations;
    return !a
      || typeof a.readOnlyHint !== 'boolean'
      || typeof a.destructiveHint !== 'boolean'
      || typeof a.idempotentHint !== 'boolean'
      || typeof a.openWorldHint !== 'boolean';
  });
  // Stubs above declare annotations; this test catches BUILT_IN_TOOLS that forgot to add them.
  // The squad MCP tools' annotations live in mcp-agent-server (one process up); covered by
  // mcp-squad-integration-test's surface assertions, not here.
  assert.equal(
    missing.length, 0,
    `Tools missing annotations: ${missing.map((t) => t.name).join(', ')}. See CONTRIBUTING-A-TOOL.md §3.5.`,
  );
});

test('eager-token-budget: EAGER_TOOL_BUDGET_TOK / EAGER_TOOL_CAP ratio sanity', () => {
  // Phase 9 §3.6 bumped EAGER_TOOL_CAP 28→29. Budget stayed 4500.
  // Per-tool average should fall in a reasonable range — too low means tools are starving for room
  // to describe themselves; too high means descriptions are inflating. CONTRIBUTING-A-TOOL.md §3.4
  // pins 200/tool max; healthy average is ~100-180.
  const avgPerTool = EAGER_TOOL_BUDGET_TOK / EAGER_TOOL_CAP;
  assert.ok(avgPerTool >= 100, `avg ${avgPerTool.toFixed(0)} tok/tool < 100 — descriptions cramped, raise BUDGET`);
  assert.ok(avgPerTool <= 200, `avg ${avgPerTool.toFixed(0)} tok/tool > 200 — descriptions bloated, trim`);
});
