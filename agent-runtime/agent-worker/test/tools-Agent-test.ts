#!/usr/bin/env tsx
// Layer A — Agent (sub-agent) tool unit tests. The spawner is injected per session, so we
// test by registering a fake spawner that returns canned final text.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentTool, setAgentSpawner, type AgentSpawner } from '../src/tools/Agent';
import type { ToolCtx } from '@nomik/agent-engine';

const CTX: ToolCtx = {
  agentId: 'a', threadId: 't', workspaceId: 'w', toolUseId: 'tu_parent',
  cwd: '/tmp', memDir: '/tmp/mem',
};

test('Agent: tool name is "Agent"', () => {
  assert.equal(AgentTool.name, 'Agent');
});

test('Agent: missing prompt returns isError', async () => {
  setAgentSpawner(async () => 'unused');
  try {
    const r = await AgentTool.execute({}, CTX);
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /prompt is required/);
  } finally {
    setAgentSpawner(null);
  }
});

test('Agent: no spawner registered returns isError', async () => {
  setAgentSpawner(null);
  const r = await AgentTool.execute({ prompt: 'do x' }, CTX);
  assert.equal(r.isError, true);
  assert.match(JSON.stringify(r.content), /no spawner registered/);
});

test('Agent: spawner receives prompt + agentType + parentToolUseId', async () => {
  let received: unknown = null;
  const spawner: AgentSpawner = async (req) => {
    received = req;
    return 'sub-agent done';
  };
  setAgentSpawner(spawner);
  try {
    const r = await AgentTool.execute({ prompt: 'review utils.ts', agentType: 'code-reviewer' }, CTX);
    assert.equal(r.isError, undefined);
    assert.deepEqual(received, {
      agentType: 'code-reviewer',
      prompt: 'review utils.ts',
      allowedTools: undefined,
      parentToolUseId: 'tu_parent',
    });
    assert.deepEqual(r.content, [{ type: 'text', text: 'sub-agent done' }]);
  } finally {
    setAgentSpawner(null);
  }
});

test('Agent: default agentType is "general-purpose"', async () => {
  let received: unknown = null;
  setAgentSpawner(async (req) => { received = req; return 'x'; });
  try {
    await AgentTool.execute({ prompt: 'go' }, CTX);
    assert.equal((received as { agentType?: string }).agentType, 'general-purpose');
  } finally {
    setAgentSpawner(null);
  }
});

test('Agent: allowedTools whitelist is forwarded verbatim', async () => {
  let received: unknown = null;
  setAgentSpawner(async (req) => { received = req; return 'x'; });
  try {
    await AgentTool.execute({ prompt: 'go', allowedTools: ['Read', 'Grep'] }, CTX);
    assert.deepEqual((received as { allowedTools?: unknown }).allowedTools, ['Read', 'Grep']);
  } finally {
    setAgentSpawner(null);
  }
});

test('Agent: spawner throwing becomes isError with the error message', async () => {
  setAgentSpawner(async () => { throw new Error('rate limited'); });
  try {
    const r = await AgentTool.execute({ prompt: 'go' }, CTX);
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /sub-agent failed: rate limited/);
  } finally {
    setAgentSpawner(null);
  }
});

test('Agent: returned content is just the sub-agent\'s final text (no other blocks)', async () => {
  setAgentSpawner(async () => 'just text\nwith two lines');
  try {
    const r = await AgentTool.execute({ prompt: 'go' }, CTX);
    assert.equal(r.isError, undefined);
    assert.deepEqual(r.content, [{ type: 'text', text: 'just text\nwith two lines' }]);
  } finally {
    setAgentSpawner(null);
  }
});

test('Agent: schema requires prompt + has agentType + allowedTools optional', () => {
  const schema = AgentTool.inputSchema as { required?: string[]; properties?: Record<string, unknown> };
  assert.deepEqual(schema.required, ['prompt']);
  assert.ok(schema.properties?.agentType);
  assert.ok(schema.properties?.allowedTools);
});
