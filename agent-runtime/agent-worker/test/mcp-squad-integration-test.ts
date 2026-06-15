#!/usr/bin/env tsx
// Integration — spawn the REAL squad mcp-agent-server bundle, run it through the FULL engine
// chain (mcpServerAsTools → registerMcpTools → ToolRegistry.toApiSchema), and assert the
// collaboration tools land in the Anthropic tools[] array under their BARE names. This is the
// deterministic answer to "does the model actually receive agent_list/send_message?" — no
// container, no reaper, no LLM. Requires the squad bundle to be built (dist/index.cjs); skips
// cleanly if it's missing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ToolRegistry } from '@nomik/agent-engine';
import '../src/engineHost'; // engine-package host bindings (in-process MCP routing)
import { BUILT_IN_TOOLS, SERVER_TOOLS } from '../src/tools';
import { mcpServerAsTools, registerMcpTools } from '@nomik/agent-engine';

const SQUAD_BUNDLE = resolve(__dirname, '../../mcp-agent-server/dist/index.cjs');
const HAVE_SQUAD = existsSync(SQUAD_BUNDLE);

// The squad server boots stdin-first (NATS-independent handshake), so it responds to
// initialize/tools/list even pointed at an unreachable NATS. Provide the required env guards.
const SQUAD_SPEC = {
  name: 'squad',
  command: 'node',
  args: [SQUAD_BUNDLE],
  env: {
    AGENT_ID: 'itest-agent',
    WORKSPACE_ID: 'itest-ws',
    NATS_URL: 'nats://127.0.0.1:59998', // intentionally unreachable — proves NATS-independence
    NATS_CREDS: '-----BEGIN NATS USER JWT-----\nx\n------END NATS USER JWT------',
    WORKSPACES_API_URL: 'http://localhost:3103',
    AGENT_API_TOKEN: 'itest-token',
    OPERATOR_USER_ID: 'itest-op',
    OPERATOR_NAME: 'iTest Operator',
  },
};

test('squad bundle → full engine chain exposes collaboration tools as BARE names in tools[]', { skip: !HAVE_SQUAD }, async () => {
  // 1. Connect to the real squad server + wrap its tools (robust connect: timeout + retry).
  const squadTools = await mcpServerAsTools(SQUAD_SPEC, { timeoutMs: 20_000, retries: 2 });
  assert.ok(squadTools.length >= 30, `expected squad to expose its full toolset, got ${squadTools.length}`);

  // 2. Build the registry exactly as the engine does: built-ins + server tools + squad (collision-safe).
  const registry = new ToolRegistry();
  registry.registerAll([...BUILT_IN_TOOLS]);
  registry.registerAll([...SERVER_TOOLS]);
  registerMcpTools(registry, squadTools, 'itest');

  // 3. The collaboration tools the persona references must be present under their BARE names.
  for (const name of ['agent_list', 'send_message', 'board_task_claim', 'board_task_update', 'raise_hand']) {
    assert.equal(registry.has(name), true, `registry missing bare '${name}'`);
  }

  // 4. They must survive serialization into the Anthropic tools[] array with API-valid names.
  const apiTools = registry.toApiSchema({ cacheTail: { type: 'ephemeral', ttl: '1h' } });
  const apiNames = new Set(apiTools.map((t) => t.name).filter(Boolean) as string[]);
  assert.ok(apiNames.has('agent_list'), 'agent_list not in API tools[]');
  assert.ok(apiNames.has('send_message'), 'send_message not in API tools[]');
  for (const t of apiTools) {
    if (t.name) assert.match(t.name, /^[a-zA-Z0-9_-]{1,128}$/, `API tool name violates pattern: ${t.name}`);
  }

  // 5. Phase 2 (AGENT-TOOL-PLANE.md §3.2 + §3.13): connector_suggest is the underscore-form wire
  // name (was oracle.suggest_connector pre-rename). asTools.ts sanitization still strips dots from
  // dynamic <kind>.<action> tool names; static tools now define their wire names with underscores
  // directly so wire = bare.
  assert.ok(apiNames.has('connector_suggest'), 'connector_suggest not present');
  assert.equal(apiNames.has('oracle.suggest_connector'), false, 'legacy dotted form must NOT reappear');
  assert.equal(apiNames.has('oracle_suggest_connector'), false, 'legacy underscored form must NOT reappear');

  // 6. Board contract drift guard (SELF-ORCHESTRATION-PROTOCOL §15): the board Task shape is duplicated
  //    across the MCP writer ↔ gateway reader. Assert the writer declares `dependsOn` so it can't silently
  //    drift from the gateway's Board.ts (where the cross-board integrity rail reads it).
  for (const name of ['board_task_create', 'board_task_update']) {
    const t = apiTools.find((x) => x.name === name);
    assert.ok((t?.input_schema as { properties?: Record<string, unknown> } | undefined)?.properties?.dependsOn,
      `${name} must declare 'dependsOn' (MCP↔gateway board contract drift guard)`);
  }

  // Cleanup: close the pooled client so the test process exits.
  const { shutdownPool } = await import('@nomik/agent-engine');
  await shutdownPool();
});
