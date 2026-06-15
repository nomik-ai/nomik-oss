#!/usr/bin/env tsx
// Layer A — MCP-server configuration contract test.
//
// engines/mcp.ts is the single source of truth for which MCP servers each engine
// connects to + the spawn command-line + env block. A regression here means
// agents lose access to squad coordination / shell / skills silently
// — they keep running but with the wrong tool surface. We lock both the SHAPE
// (transport, command, args) and the WORKSPACE_MCP composition (only filesystem
// + shell, no mem0 — see WS-CONTAINER spec v1.13).

import { test } from 'node:test';
import assert from 'node:assert/strict';

// engines/mcp.ts throws at module-load when NATS_CREDS is unset (broker is in
// operator/resolver mode since PR4 P3 phase 2c). Inject a stub before the
// module's first import. esbuild's CJS output rejects top-level await, so
// every test lazy-imports the module after this env-set is observable.
process.env.NATS_CREDS = process.env.NATS_CREDS || 'STUB-NATS-CREDS-FOR-TEST';

test('SQUAD_MCP: spawn shape points at the PR4 dist artifact', async () => {
  const mcp = await import('../src/engines/mcp');
  assert.equal(mcp.SQUAD_MCP.name, 'squad');
  assert.equal(mcp.SQUAD_MCP.transport, 'stdio');
  assert.equal(mcp.SQUAD_MCP.command, 'node');
  // CRITICAL: the path must be .cjs (the bundled output), not .js or .mjs.
  // PR4 renamed the runtime artifact extension; a regression here = bin not
  // found → the squad MCP fails to spawn → silent loss of all coordination tools.
  assert.deepEqual(mcp.SQUAD_MCP.args, ['/app/mcp-agent-server/index.cjs']);
});

test('SQUAD_MCP: env block forwards every identity claim the server requires', async () => {
  const mcp = await import('../src/engines/mcp');
  // mcp-agent-server refuses to boot without OPERATOR_USER_ID + OPERATOR_NAME +
  // WORKSPACE_ID + AGENT_API_TOKEN + WORKSPACES_API_URL. Forward all of them.
  const envKeys = Object.keys(mcp.SQUAD_MCP.env);
  for (const required of ['NATS_URL', 'NATS_CREDS', 'AGENT_ID', 'OPERATOR_USER_ID', 'OPERATOR_NAME', 'WORKSPACE_ID', 'AGENT_API_TOKEN', 'WORKSPACES_API_URL']) {
    assert.ok(envKeys.includes(required), `SQUAD_MCP.env is missing ${required}`);
  }
});

test('SKILLS_MCP: spawn shape points at the PR4 dist artifact', async () => {
  const mcp = await import('../src/engines/mcp');
  assert.equal(mcp.SKILLS_MCP.name, 'skills');
  assert.equal(mcp.SKILLS_MCP.transport, 'stdio');
  assert.equal(mcp.SKILLS_MCP.command, 'node');
  assert.deepEqual(mcp.SKILLS_MCP.args, ['/app/mcp-skills-server/index.cjs']);
  assert.ok('AGENT_MEMORY' in mcp.SKILLS_MCP.env, 'SKILLS_MCP.env must forward AGENT_MEMORY');
});

test('WORKSPACE_MCP: composition is filesystem + shell ONLY (no mem0)', async () => {
  const mcp = await import('../src/engines/mcp');
  // WS-CONTAINER v1.13 — mcp-mem0-server retired; kb_* in mcp-agent-server
  // covers the same /v1/workspaces/<id>/knowledge endpoints.
  const names = mcp.WORKSPACE_MCP.map((s: any) => s.name);
  assert.deepEqual(names.sort(), ['filesystem', 'shell']);
  assert.equal(mcp.WORKSPACE_MCP.length, 2, 'WORKSPACE_MCP must be exactly 2 entries (filesystem + shell)');
});

test('WORKSPACE_MCP: shell server points at the bundled .cjs artifact', async () => {
  const mcp = await import('../src/engines/mcp');
  const shell = mcp.WORKSPACE_MCP.find((s: any) => s.name === 'shell');
  assert.ok(shell, 'WORKSPACE_MCP missing shell entry');
  assert.equal(shell.transport, 'stdio');
  assert.equal(shell.command, 'node');
  assert.deepEqual(shell.args, ['/app/mcp-shell-server/index.cjs']);
});

test('WORKSPACE_MCP: filesystem server uses the pre-installed cli-binaries entry', async () => {
  const mcp = await import('../src/engines/mcp');
  const fs = mcp.WORKSPACE_MCP.find((s: any) => s.name === 'filesystem');
  assert.ok(fs, 'WORKSPACE_MCP missing filesystem entry');
  assert.equal(fs.transport, 'stdio');
  assert.equal(fs.command, 'npx');
  assert.deepEqual(fs.args, ['-y', '@modelcontextprotocol/server-filesystem', '/workspace']);
});

test('engines/mcp.ts does NOT export MEMORY_MCP (retired 2026-05-25)', async () => {
  const mcp: any = await import('../src/engines/mcp');
  assert.equal(mcp.MEMORY_MCP, undefined,
    'MEMORY_MCP should have been removed in WS-CONTAINER v1.13 (mcp-mem0-server retired)');
});
