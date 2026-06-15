#!/usr/bin/env tsx
// Layer A — MCP asTools translator unit tests. Uses clientAsTools (the DI-friendly variant)
// with a hand-rolled fake Client — no MCP subprocess spawn, fully hermetic.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MCP_PREFIX, clientAsTools, subscribeToolChangesOnClient, _resetToolChangeListenersForTests, _resetConnectCardSurfaceForTests } from '../src/mcp/asTools';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { ToolCtx } from '../src/tools/types';

const CTX: ToolCtx = {
  agentId: 'a', threadId: 't', workspaceId: 'w', toolUseId: 'tu', cwd: '/tmp', memDir: '/tmp/mem',
};

interface FakeTool { name: string; description?: string; inputSchema: object; }
type FakeCallImpl = (name: string, args: unknown) => unknown;

function makeFakeClient(tools: FakeTool[], callImpl: FakeCallImpl): Client {
  return {
    listTools: async () => ({ tools }),
    callTool: async ({ name, arguments: args }: { name: string; arguments?: unknown }) => callImpl(name, args),
  } as unknown as Client;
}

test('clientAsTools: tools are exposed by their BARE name (persona references match)', async () => {
  const fake = makeFakeClient(
    [{ name: 'send_message', description: 'send', inputSchema: { type: 'object' } }],
    () => ({ content: [{ type: 'text', text: 'ok' }] }),
  );
  const tools = await clientAsTools(fake, 'squad');
  assert.equal(tools.length, 1);
  // Bare name — the worker's normalizeToolName() restores the mcp__squad__ prefix for tracking.
  assert.equal(tools[0].name, 'send_message');
  assert.equal(tools[0].description, 'send');
  // The prefixed name is retained for the engine's collision fallback.
  assert.equal((tools[0] as { prefixedName?: string }).prefixedName, `${MCP_PREFIX}squad__send_message`);
});

test('clientAsTools: execute() routes to client.callTool with the RAW (un-prefixed) name', async () => {
  let captured: { name?: string; args?: unknown } = {};
  const fake = makeFakeClient(
    [{ name: 'echo', inputSchema: { type: 'object', properties: { x: { type: 'number' } } } }],
    (name, args) => {
      captured = { name, args };
      return { content: [{ type: 'text', text: 'pong' }] };
    },
  );
  const tools = await clientAsTools(fake, 'svr');
  const result = await tools[0].execute({ x: 42 }, CTX);
  assert.equal(captured.name, 'echo');
  assert.deepEqual(captured.args, { x: 42 });
  assert.deepEqual(result.content, [{ type: 'text', text: 'pong' }]);
  assert.equal(result.isError, undefined);
});

test('clientAsTools: MCP isError envelope translates to ToolResult isError', async () => {
  const fake = makeFakeClient(
    [{ name: 'fail', inputSchema: {} }],
    () => ({ content: [{ type: 'text', text: 'boom' }], isError: true }),
  );
  const tools = await clientAsTools(fake, 'svr');
  const result = await tools[0].execute({}, CTX);
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: 'text', text: 'boom' }]);
});

test('clientAsTools: thrown error in callTool becomes isError ToolResult', async () => {
  const fake = makeFakeClient(
    [{ name: 'broken', inputSchema: {} }],
    () => { throw new Error('transport dropped'); },
  );
  const tools = await clientAsTools(fake, 'svr');
  const result = await tools[0].execute({}, CTX);
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /transport dropped/);
});

test('clientAsTools: empty content blocks → "(empty)" text', async () => {
  const fake = makeFakeClient(
    [{ name: 'silent', inputSchema: {} }],
    () => ({ content: [] }),
  );
  const tools = await clientAsTools(fake, 'svr');
  const result = await tools[0].execute({}, CTX);
  assert.deepEqual(result.content, [{ type: 'text', text: '(empty)' }]);
});

test('clientAsTools: image content blocks translate to ToolResult image source', async () => {
  const fake = makeFakeClient(
    [{ name: 'snap', inputSchema: {} }],
    () => ({ content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] }),
  );
  const tools = await clientAsTools(fake, 'svr');
  const result = await tools[0].execute({}, CTX);
  assert.deepEqual(result.content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
  ]);
});

test('clientAsTools: unknown block type stringifies to text fallback', async () => {
  const fake = makeFakeClient(
    [{ name: 'weird', inputSchema: {} }],
    () => ({ content: [{ type: 'audio', data: 'xxx' } as unknown as { type: string }] }),
  );
  const tools = await clientAsTools(fake, 'svr');
  const result = await tools[0].execute({}, CTX);
  const text = (result.content as { type: 'text'; text: string }[])[0].text;
  assert.match(text, /audio/);
  assert.match(text, /xxx/);
});

test('clientAsTools: description defaults when MCP tool omits one', async () => {
  const fake = makeFakeClient(
    [{ name: 'undocumented', inputSchema: {} }],
    () => ({ content: [{ type: 'text', text: 'ok' }] }),
  );
  const tools = await clientAsTools(fake, 'svr');
  assert.match(tools[0].description, /MCP tool undocumented/);
});

test('clientAsTools: dotted MCP tool names are sanitized for the API but execute uses the ORIGINAL name', async () => {
  // Post-Phase-2: all STATIC squad tools are defined with underscore names directly (no dot form
  // remains in the catalog). Dynamic connector tools still arrive as `<kind>.<action>` from the
  // workspaces-api hot-load — this test pins the sanitizer's dot→underscore behavior using a
  // representative dynamic-style name (e.g. github.create_issue → github_create_issue).
  let calledName: string | undefined;
  const fake = makeFakeClient(
    [{ name: 'github.create_issue', inputSchema: { type: 'object' } }],
    (name) => { calledName = name; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'squad');
  // Bare name with the dot replaced with _ (Anthropic requires ^[a-zA-Z0-9_-]{1,128}$).
  assert.equal(tools[0].name, 'github_create_issue');
  assert.match(tools[0].name, /^[a-zA-Z0-9_-]{1,128}$/);
  // But the wire call uses the ORIGINAL dotted name so server dispatch still works.
  await tools[0].execute({}, CTX);
  assert.equal(calledName, 'github.create_issue');
});

test('registerMcpTools: bare names register; collisions fall back to the mcp__server__ prefix', async () => {
  const { registerMcpTools } = await import('../src/mcp/asTools');
  const { ToolRegistry } = await import('../src/tools/registry');
  const reg = new ToolRegistry();
  // Pre-occupy 'send_message' to force a collision on the second registration.
  reg.register({ name: 'send_message', description: 'builtin', inputSchema: {}, execute: async () => ({ content: 'x' }) });

  const fakeA = makeFakeClient([{ name: 'send_message', inputSchema: {} }], () => ({ content: [{ type: 'text', text: 'a' }] }));
  const toolsA = await clientAsTools(fakeA, 'squad');
  registerMcpTools(reg, toolsA, 'test');

  // The colliding tool registered under its prefixed fallback name, not lost.
  assert.equal(reg.has('send_message'), true);            // the pre-existing one
  assert.equal(reg.has('mcp__squad__send_message'), true); // the fallback
});

test('registerMcpTools: non-colliding tools register under their bare names', async () => {
  const { registerMcpTools } = await import('../src/mcp/asTools');
  const { ToolRegistry } = await import('../src/tools/registry');
  const reg = new ToolRegistry();
  const fake = makeFakeClient(
    [{ name: 'agent_list', inputSchema: {} }, { name: 'board_task_claim', inputSchema: {} }],
    () => ({ content: [{ type: 'text', text: 'x' }] }),
  );
  registerMcpTools(reg, await clientAsTools(fake, 'squad'), 'test');
  assert.equal(reg.has('agent_list'), true);
  assert.equal(reg.has('board_task_claim'), true);
  assert.equal(reg.has('mcp__squad__list_agents'), false); // bare, no prefix needed
});

test('clientAsTools: every wrapped name satisfies the Anthropic tool-name pattern', async () => {
  const fake = makeFakeClient(
    [
      { name: 'a.b.c', inputSchema: {} },
      { name: 'has spaces', inputSchema: {} },
      { name: 'unicodé', inputSchema: {} },
    ],
    () => ({ content: [{ type: 'text', text: 'x' }] }),
  );
  const tools = await clientAsTools(fake, 'sv.r');
  for (const t of tools) {
    assert.match(t.name, /^[a-zA-Z0-9_-]{1,128}$/, `bad name: ${t.name}`);
  }
});

test('MCP_PREFIX is "mcp__" (locked — normalizeToolName depends on this)', () => {
  assert.equal(MCP_PREFIX, 'mcp__');
});

// ── subscribeToolChangesOnClient (C3 — mid-session tools/list_changed re-list) ──

interface NotifyingClient {
  client: Client;
  setTools: (t: FakeTool[]) => void;
  fire: () => Promise<void>;
}
function makeNotifyingClient(initial: FakeTool[]): NotifyingClient {
  let tools = initial;
  let handler: ((n: unknown) => void | Promise<void>) | null = null;
  const client = {
    listTools: async () => ({ tools }),
    callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    // Capture the handler the subscription installs (mirrors the real SDK Client API).
    setNotificationHandler: (_schema: unknown, h: (n: unknown) => void | Promise<void>) => { handler = h; },
  } as unknown as Client;
  return {
    client,
    setTools: (t) => { tools = t; },
    fire: async () => { if (handler) await handler({ method: 'notifications/tools/list_changed' }); },
  };
}

test('subscribeToolChangesOnClient: list_changed re-lists + delivers the FULL fresh tool set', async () => {
  _resetToolChangeListenersForTests();
  const nc = makeNotifyingClient([{ name: 'send_message', inputSchema: {} }]);
  let received: string[] | null = null;
  subscribeToolChangesOnClient(nc.client, 'squad-A', (tools) => { received = tools.map((t) => t.name); });

  // Connector tool registered server-side, then list_changed fires.
  nc.setTools([{ name: 'send_message', inputSchema: {} }, { name: 'linear_create_issue', inputSchema: {} }]);
  await nc.fire();

  assert.deepEqual(received, ['send_message', 'linear_create_issue']);
});

test('subscribeToolChangesOnClient: reconciles immediately at subscribe-time (closes the connector boot race)', async () => {
  _resetToolChangeListenersForTests();
  // The server already registered connector tools AND emitted list_changed BEFORE we subscribed —
  // that notification is lost. The subscribe-time reconcile must still deliver the current surface.
  const nc = makeNotifyingClient([
    { name: 'send_message', inputSchema: {} },
    { name: 'google_workspace.gmail_api', inputSchema: {} },
  ]);
  let received: string[] | null = null;
  subscribeToolChangesOnClient(nc.client, 'squad-race', (tools) => { received = tools.map((t) => t.name); });
  // No nc.fire() — no notification is sent. The immediate re-list alone must converge the subscriber.
  await new Promise((r) => setTimeout(r, 0)); // flush the async clientAsTools().then(cb)
  // Dotted connector names are sanitized to the Anthropic tool-name pattern (dot → underscore);
  // execute() still routes via the ORIGINAL dotted name (locked by the dotted-name test above).
  assert.deepEqual(received, ['send_message', 'google_workspace_gmail_api']);
});

test('subscribeToolChangesOnClient: fans out to every session subscribed to the same client', async () => {
  _resetToolChangeListenersForTests();
  const nc = makeNotifyingClient([{ name: 'send_message', inputSchema: {} }]);
  let a = 0, b = 0;
  subscribeToolChangesOnClient(nc.client, 'squad-B', () => { a++; });
  subscribeToolChangesOnClient(nc.client, 'squad-B', () => { b++; });
  await new Promise((r) => setTimeout(r, 0)); // let the subscribe-time reconcile settle first
  a = 0; b = 0; // measure the NOTIFICATION fan-out, not the initial reconcile
  await nc.fire();
  assert.equal(a, 1);
  assert.equal(b, 1);
});

test('subscribeToolChangesOnClient: unsubscribe stops further callbacks (no leak after dispose)', async () => {
  _resetToolChangeListenersForTests();
  const nc = makeNotifyingClient([{ name: 'send_message', inputSchema: {} }]);
  let calls = 0;
  const unsub = subscribeToolChangesOnClient(nc.client, 'squad-C', () => { calls++; });
  await new Promise((r) => setTimeout(r, 0)); // subscribe-time reconcile → calls = 1
  await nc.fire();                            // notification → calls = 2
  unsub();
  await nc.fire();                            // unsubscribed → no further callback
  assert.equal(calls, 2, 'one subscribe-time reconcile + one notification, none after unsubscribe');
});

// ── RUN_STAMPED_TOOLS — runId + traceId injection (AGENT-TURN-AND-ORDERING.md §4 + Q4 §12) ────
// These lock the worker → squad-MCP wire contract: the bare `send_message` MCP call receives
// runId+traceId stamped onto args from the in-process runContext. Without these stamps, the
// persisted reply can't bind exactly to its activity turn (D2 reload defect) and a delegate/
// automation chain can't share one trace timeline (Q4). `broadcast` was previously a sibling
// tool, now a flag on send_message; the runId stamp travels with it via the same wire call.

test('asTools: send_message receives runId + traceId from runContext (RUN_STAMPED_TOOLS)', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: { name?: string; args?: any } = {};
  const fake = makeFakeClient(
    [{ name: 'send_message', inputSchema: {} }],
    (name, args) => { captured = { name, args }; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'squad');
  pushCurrentRun(CTX.threadId, 'run-XYZ', 'trace-ABC');
  await tools[0].execute({ to: 'agent-b', message: 'hi' }, CTX);
  assert.equal(captured.name, 'send_message');
  assert.equal((captured.args as any).runId, 'run-XYZ', 'runId stamped onto send_message');
  assert.equal((captured.args as any).traceId, 'trace-ABC', 'traceId stamped (Q4 cross-hop)');
  // Original args preserved.
  assert.equal((captured.args as any).to, 'agent-b');
  assert.equal((captured.args as any).message, 'hi');
});

test('asTools: non-stamped tools receive args UNCHANGED (no runId/traceId injection)', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'agent_list', inputSchema: {} }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'squad');
  pushCurrentRun('thread-C', 'run-3', 'trace-3');
  await tools[0].execute({ filter: 'role:lead' }, { ...CTX, threadId: 'thread-C' });
  assert.equal(captured.filter, 'role:lead');
  assert.ok(!('runId' in captured), 'agent_list must NOT receive runId');
  assert.ok(!('traceId' in captured), 'agent_list must NOT receive traceId');
});

test('asTools: send_message without an active turn (no runContext) → no runId/traceId stamped', async () => {
  // pushCurrentRun(threadId, ...) registers a turn for THAT thread; an asTools call on a
  // different thread has no active context and must NOT stamp stale ids.
  const { pushCurrentRun } = await import('../src/runContext');
  pushCurrentRun('thread-other', 'run-other', 'trace-other');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'send_message', inputSchema: {} }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'squad');
  await tools[0].execute({ to: 'x', message: 'y' }, { ...CTX, threadId: 'thread-NEW-no-context' });
  assert.ok(!('runId' in captured), 'no active run on this thread → no runId stamp');
  assert.ok(!('traceId' in captured), 'no active run on this thread → no traceId stamp');
});

test('asTools: runId stamped even when traceId is absent (Q4 is optional, runId is not)', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'send_message', inputSchema: {} }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'squad');
  pushCurrentRun('thread-D', 'run-D'); // no traceId
  await tools[0].execute({ to: 'x', message: 'y' }, { ...CTX, threadId: 'thread-D' });
  assert.equal(captured.runId, 'run-D');
  assert.ok(!('traceId' in captured), 'absent traceId must not stamp a sentinel value');
});

// ── AUTO MODEL ROUTING — schema-driven model/effort stamp (the per-message model badge) ──────
// The routed model+effort are a per-TURN fact; the worker stamps them onto EVERY message-producing
// tool whose inputSchema declares `model`/`effort` (send_message/say replies, ask_user elicitations,
// widget posts) — so the chat-history badge shows on every surfaced message, not just the
// turn_result auto-reply. Schema-driven (NOT a tool whitelist) so a new message tool opts in just by
// declaring the fields. UNLIKE runId/traceId (reply-identity, RUN_STAMPED_TOOLS only), model/effort
// are pure display metadata and ride any message the turn surfaces.

test('asTools: a tool whose schema declares model/effort gets the routed values stamped', async () => {
  const { pushCurrentRun, setCurrentModel } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'widget_post', inputSchema: { type: 'object', properties: { blocks: {}, model: { type: 'string' }, effort: { type: 'string' } } } }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'squad');
  pushCurrentRun('thread-M', 'run-M');
  setCurrentModel('thread-M', 'deepseek-v4-flash', 'high');
  await tools[0].execute({ blocks: [] }, { ...CTX, threadId: 'thread-M' });
  assert.equal(captured.model, 'deepseek-v4-flash', 'routed model stamped on a schema-declaring message tool');
  assert.equal(captured.effort, 'high', 'routed effort stamped alongside the model');
});

test('asTools: a tool that does NOT declare model in its schema is never model-stamped', async () => {
  const { pushCurrentRun, setCurrentModel } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'agent_list', inputSchema: { type: 'object', properties: { filter: { type: 'string' } } } }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'squad');
  pushCurrentRun('thread-N', 'run-N');
  setCurrentModel('thread-N', 'deepseek-v4-flash', 'high');
  await tools[0].execute({ filter: 'role:lead' }, { ...CTX, threadId: 'thread-N' });
  assert.ok(!('model' in captured), 'a non-message tool (no model in schema) must not be model-stamped');
  assert.ok(!('effort' in captured), 'a non-message tool must not be effort-stamped');
});

// ── Scope defaults: channelId + thread auto-injection for widget-posting tools ────────────────
// Tools whose inputSchema declares `channelId`/`thread` get those defaults filled from the
// inbound turn's scope. Without this, widget tools (connector_suggest / propose_workflow /
// propose_automation / request_hire) silently lose thread context — the widget appeared in MAIN
// even when the operator asked inside a thread.

test('asTools: widget tool with channelId+thread in schema → defaults from inbound turn scope', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'connector_suggest', inputSchema: { type: 'object', properties: { kind: { type: 'string' }, channelId: { type: 'string' }, thread: { type: 'string' } } } }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'oracle');
  pushCurrentRun('thread-W1', 'run-w1', undefined, 'dm.alice.oracle', 'root-msg-42');
  await tools[0].execute({ kind: 'qonto' }, { ...CTX, threadId: 'thread-W1' });
  assert.equal(captured.kind, 'qonto', 'agent args preserved');
  assert.equal(captured.channelId, 'dm.alice.oracle', 'channelId defaulted from inbound scope');
  assert.equal(captured.thread, 'root-msg-42', 'thread defaulted from inbound scope');
});

test('asTools: agent-supplied channelId/thread WIN over runContext defaults', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'propose_workflow', inputSchema: { type: 'object', properties: { channelId: { type: 'string' }, thread: { type: 'string' } } } }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'oracle');
  pushCurrentRun('thread-W2', 'run-w2', undefined, 'dm.alice.oracle', 'root-msg-A');
  await tools[0].execute({ channelId: 'channel.other', thread: 'root-msg-B' }, { ...CTX, threadId: 'thread-W2' });
  assert.equal(captured.channelId, 'channel.other', 'explicit agent channelId not overridden');
  assert.equal(captured.thread, 'root-msg-B', 'explicit agent thread not overridden');
});

// connector_suggest's CARD must track the reply scope — UNLIKE send_message/propose_workflow it
// can't fork a sub-thread, because the operator reads the card next to the agent's prose reply.
// User-reported 2026-06-11: a MAIN turn where the model copied the situation header's
// `thread="<this message id>"` affordance onto the card opened a NEW thread off that message, so the
// card landed in a thread while the prose reply stayed in MAIN. The host clamps the card to the turn.
test('asTools: connector_suggest in a MAIN turn → model-supplied thread is DROPPED (card stays in MAIN)', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'connector_suggest', inputSchema: { type: 'object', properties: { kind: { type: 'string' }, channelId: { type: 'string' }, thread: { type: 'string' } } } }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'oracle');
  // MAIN turn: envelope has a channel but NO thread.
  pushCurrentRun('thread-CS1', 'run-cs1', undefined, 'channel.global', undefined);
  await tools[0].execute({ kind: 'github', channelId: 'channel.global', thread: 'msg-root-2d3afc6b' }, { ...CTX, threadId: 'thread-CS1' });
  assert.ok(!('thread' in captured), 'connector_suggest card in MAIN must NOT carry a model-opened thread');
  assert.equal(captured.channelId, 'channel.global', 'channelId preserved');
});

test('asTools: connector_suggest with a divergent thread → CLAMPED to the envelope thread', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'connector_suggest', inputSchema: { type: 'object', properties: { kind: { type: 'string' }, channelId: { type: 'string' }, thread: { type: 'string' } } } }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'oracle');
  // The agent was addressed INSIDE thread root-real; a model-supplied different thread is clamped back.
  pushCurrentRun('thread-CS2', 'run-cs2', undefined, 'channel.global', 'root-real');
  await tools[0].execute({ kind: 'stripe', channelId: 'channel.global', thread: 'root-other' }, { ...CTX, threadId: 'thread-CS2' });
  assert.equal(captured.thread, 'root-real', 'card clamped to the scope the agent was addressed in');
});

test('asTools: connector_suggest passing the SAME thread it was addressed in → unchanged', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'connector_suggest', inputSchema: { type: 'object', properties: { kind: { type: 'string' }, channelId: { type: 'string' }, thread: { type: 'string' } } } }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'oracle');
  pushCurrentRun('thread-CS3', 'run-cs3', undefined, 'channel.global', 'root-real');
  await tools[0].execute({ kind: 'qonto', channelId: 'channel.global', thread: 'root-real' }, { ...CTX, threadId: 'thread-CS3' });
  assert.equal(captured.thread, 'root-real', 'matching thread is a no-op (card in the thread it was asked in)');
});

// Cross-channel routing (oraclePrep OVERRIDE 2: oracle opens a fresh project channel and posts the
// connect card THERE). A thread belongs to its channel, so the envelope thread must NOT leak into a
// different channel, and the no-fork clamp must NOT fire — the model owns the cross-channel scope.
test('asTools: connector_suggest routed CROSS-channel → envelope thread NOT injected (no phantom thread)', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'connector_suggest', inputSchema: { type: 'object', properties: { kind: { type: 'string' }, channelId: { type: 'string' }, thread: { type: 'string' } } } }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'oracle');
  // The ask came inside a thread in #general; the oracle routes the card to a fresh project channel.
  pushCurrentRun('thread-CS4', 'run-cs4', undefined, 'general', 'root-in-general');
  await tools[0].execute({ kind: 'github', channelId: 'channel.email-project' }, { ...CTX, threadId: 'thread-CS4' });
  assert.ok(!('thread' in captured), 'envelope thread must not leak into a different channel');
  assert.equal(captured.channelId, 'channel.email-project', 'cross-channel target preserved');
});

test('asTools: connector_suggest CROSS-channel with an explicit thread → kept (model owns the target scope)', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'connector_suggest', inputSchema: { type: 'object', properties: { kind: { type: 'string' }, channelId: { type: 'string' }, thread: { type: 'string' } } } }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'oracle');
  pushCurrentRun('thread-CS5', 'run-cs5', undefined, 'general', 'root-in-general');
  await tools[0].execute({ kind: 'stripe', channelId: 'channel.email-project', thread: 'root-in-project' }, { ...CTX, threadId: 'thread-CS5' });
  assert.equal(captured.thread, 'root-in-project', 'cross-channel thread is not clamped to the envelope channel');
});

// Same-channel id-format robustness: envelope is the BARE id ("general"), model passes the prefixed
// reply form ("channel.general"). Normalized compare must treat them as the same room (else the clamp
// silently no-ops and the split bug returns).
test('asTools: connector_suggest bare-vs-prefixed channelId is treated as SAME channel → clamp still fires', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'connector_suggest', inputSchema: { type: 'object', properties: { kind: { type: 'string' }, channelId: { type: 'string' }, thread: { type: 'string' } } } }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'oracle');
  pushCurrentRun('thread-CS6', 'run-cs6', undefined, 'general', undefined); // envelope = BARE "general", MAIN
  await tools[0].execute({ kind: 'github', channelId: 'channel.general', thread: 'msg-root' }, { ...CTX, threadId: 'thread-CS6' });
  assert.ok(!('thread' in captured), 'prefixed channelId still matches bare envelope → spurious thread dropped');
});

test('asTools: non-thread inbound → channelId defaulted, thread stays absent (not undefined-injected)', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'propose_automation', inputSchema: { type: 'object', properties: { channelId: { type: 'string' }, thread: { type: 'string' } } } }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'oracle');
  pushCurrentRun('thread-W3', 'run-w3', undefined, 'channel.team-x', undefined);
  await tools[0].execute({}, { ...CTX, threadId: 'thread-W3' });
  assert.equal(captured.channelId, 'channel.team-x');
  assert.ok(!('thread' in captured), 'no thread on inbound → thread field not injected');
});

test('asTools: tool without channelId/thread in schema is UNAFFECTED by scope defaults', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'agent_list', inputSchema: { type: 'object', properties: { filter: { type: 'string' } } } }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'squad');
  pushCurrentRun('thread-W4', 'run-w4', undefined, 'channel.team-x', 'root-msg-99');
  await tools[0].execute({ filter: 'role:lead' }, { ...CTX, threadId: 'thread-W4' });
  assert.equal(captured.filter, 'role:lead');
  assert.ok(!('channelId' in captured), 'channelId not in schema → not injected');
  assert.ok(!('thread' in captured), 'thread not in schema → not injected');
});

test('asTools: no active turn on this thread → no channelId/thread injection (stale-scope guard)', async () => {
  const { pushCurrentRun } = await import('../src/runContext');
  let captured: any = {};
  const fake = makeFakeClient(
    [{ name: 'connector_suggest', inputSchema: { type: 'object', properties: { channelId: { type: 'string' }, thread: { type: 'string' } } } }],
    (_name, args) => { captured = args; return { content: [{ type: 'text', text: 'ok' }] }; },
  );
  const tools = await clientAsTools(fake, 'oracle');
  pushCurrentRun('thread-other', 'run-other', undefined, 'channel.elsewhere', 'root-elsewhere');
  await tools[0].execute({ kind: 'qonto' }, { ...CTX, threadId: 'thread-W5-no-context' });
  assert.ok(!('channelId' in captured), 'no active run on this thread → no scope injection');
  assert.ok(!('thread' in captured), 'no active run on this thread → no scope injection');
});

// ── CONNECT-CARD-AUTOSURFACE — deterministic connect card on `[connector_not_bound]` ─────────────
// A `<kind>.<action>` connector call on an UNBOUND kind returns the squad server's `[connector_not_bound]`
// structuredContent envelope. The host must surface the connect card ITSELF (call connector_suggest with
// the turn's channel) instead of relying on the model to choose to — closing the 2026-06-12 "I never get
// the gmail widget" discretion gap. These lock the deterministic behavior + its graceful-fallback edges.

// A fake squad client whose dotted connector tool returns not_bound, and whose connector_suggest
// records the call + returns ok (or isError, to exercise the fallback). Returns the call log.
function makeNotBoundClient(opts: { kind: string; action?: string; suggestFails?: boolean } & { dottedName?: string }) {
  const calls: Array<{ name: string; args: any }> = [];
  const dotted = opts.dottedName ?? `${opts.kind}.${opts.action ?? 'do_thing'}`;
  const client = makeFakeClient(
    [
      { name: dotted, inputSchema: { type: 'object' } },
      { name: 'connector_suggest', inputSchema: { type: 'object', properties: { kind: { type: 'string' }, reason: { type: 'string' }, channelId: { type: 'string' }, thread: { type: 'string' } } } },
    ],
    (name, args) => {
      calls.push({ name, args });
      if (name === 'connector_suggest') {
        return opts.suggestFails
          ? { content: [{ type: 'text', text: 'catalog cold' }], isError: true }
          : { content: [{ type: 'text', text: 'card posted' }] };
      }
      // The dotted connector call → the server's not_bound pre-dispatch envelope.
      return {
        content: [{ type: 'text', text: `[connector_not_bound] ${name}: ${opts.kind} is not active. Call connector_suggest(...)` }],
        structuredContent: { code: 'connector_not_bound', tool: name, kind: opts.kind, action: opts.action ?? 'do_thing' },
        isError: true,
      };
    },
  );
  return { client, calls };
}

test('autosurface: not_bound → connector_suggest auto-fired with the turn channel + override note', async () => {
  _resetConnectCardSurfaceForTests();
  delete process.env.CONNECT_CARD_AUTOSURFACE;
  const { pushCurrentRun } = await import('../src/runContext');
  const { client, calls } = makeNotBoundClient({ kind: 'stripe', action: 'list_payouts' });
  const tools = await clientAsTools(client, 'squad');
  const dotted = tools.find((t) => t.name === 'stripe_list_payouts')!;
  pushCurrentRun('thread-AS1', 'run-as1', undefined, 'dm.alice.oracle', 'root-7');

  const result = await dotted.execute({}, { ...CTX, threadId: 'thread-AS1' });

  const suggest = calls.find((c) => c.name === 'connector_suggest');
  assert.ok(suggest, 'connector_suggest was auto-fired on not_bound');
  assert.equal(suggest!.args.kind, 'stripe', 'fired for the not_bound kind');
  assert.equal(suggest!.args.channelId, 'dm.alice.oracle', 'card targets the turn channel (operator is reading)');
  assert.equal(suggest!.args.thread, 'root-7', 'card co-locates with the turn thread');
  assert.match(String(suggest!.args.reason), /list payouts/, 'reason humanizes the attempted action');
  // The model-facing result text is the override note (card already up, do not re-emit), isError kept.
  const text = (result.content as { type: 'text'; text: string }[])[0].text;
  assert.match(text, /already been posted/i, 'override note tells the model the card is up');
  assert.match(text, /do NOT call\s+connector_suggest/i, 'override note tells the model not to double-emit');
  assert.equal(result.isError, true, 'still reads as a blocked action');
  assert.equal((result as any).structuredContent?.code, 'connector_not_bound', 'structuredContent preserved');
});

test('autosurface: second not_bound for the SAME (channel, kind) does not double-post', async () => {
  _resetConnectCardSurfaceForTests();
  delete process.env.CONNECT_CARD_AUTOSURFACE;
  const { pushCurrentRun } = await import('../src/runContext');
  const { client, calls } = makeNotBoundClient({ kind: 'github', action: 'create_issue' });
  const tools = await clientAsTools(client, 'squad');
  const dotted = tools.find((t) => t.name === 'github_create_issue')!;
  pushCurrentRun('thread-AS2', 'run-as2', undefined, 'channel.general', undefined);

  await dotted.execute({}, { ...CTX, threadId: 'thread-AS2' });
  const r2 = await dotted.execute({}, { ...CTX, threadId: 'thread-AS2' });

  assert.equal(calls.filter((c) => c.name === 'connector_suggest').length, 1, 'only ONE card posted across two not_bound hits');
  // The model is still told the card is up on the repeat (consistent narration).
  assert.match((r2.content as any)[0].text, /already been posted/i, 'repeat still returns the override note');
});

test('autosurface: no operator channel (autonomous turn) → no card, server envelope passes through', async () => {
  _resetConnectCardSurfaceForTests();
  delete process.env.CONNECT_CARD_AUTOSURFACE;
  const { client, calls } = makeNotBoundClient({ kind: 'qonto' });
  const tools = await clientAsTools(client, 'squad');
  const dotted = tools.find((t) => t.name === 'qonto_do_thing')!;
  // No pushCurrentRun for this thread → getCurrentChannel returns undefined.
  const result = await dotted.execute({}, { ...CTX, threadId: 'thread-AS3-no-context' });

  assert.equal(calls.filter((c) => c.name === 'connector_suggest').length, 0, 'no channel → no auto-surface');
  // Original server envelope (the "call connector_suggest" instruction) is preserved unchanged.
  assert.match((result.content as any)[0].text, /Call connector_suggest/, 'server envelope left intact as the fallback');
});

test('autosurface: connector_suggest emit FAILS → original envelope kept (graceful fallback)', async () => {
  _resetConnectCardSurfaceForTests();
  delete process.env.CONNECT_CARD_AUTOSURFACE;
  const { pushCurrentRun } = await import('../src/runContext');
  const { client, calls } = makeNotBoundClient({ kind: 'slack', suggestFails: true });
  const tools = await clientAsTools(client, 'squad');
  const dotted = tools.find((t) => t.name === 'slack_do_thing')!;
  pushCurrentRun('thread-AS4', 'run-as4', undefined, 'channel.general', undefined);

  const result = await dotted.execute({}, { ...CTX, threadId: 'thread-AS4' });

  assert.equal(calls.filter((c) => c.name === 'connector_suggest').length, 1, 'attempted once');
  // Emit failed → no override note → the server's "call connector_suggest" instruction survives.
  assert.match((result.content as any)[0].text, /Call connector_suggest/, 'failed surface falls back to the server envelope');
  // And the failed attempt is NOT marked surfaced — a later turn may retry.
  const r2 = await dotted.execute({}, { ...CTX, threadId: 'thread-AS4' });
  assert.equal(calls.filter((c) => c.name === 'connector_suggest').length, 2, 'retried on the next not_bound (failure not cached)');
  void r2;
});

test('autosurface: the model\'s OWN connector_suggest dedups the reactive surface (no double card)', async () => {
  _resetConnectCardSurfaceForTests();
  delete process.env.CONNECT_CARD_AUTOSURFACE;
  const { pushCurrentRun } = await import('../src/runContext');
  const { client, calls } = makeNotBoundClient({ kind: 'linear', action: 'create_issue' });
  const tools = await clientAsTools(client, 'squad');
  const suggest = tools.find((t) => t.name === 'connector_suggest')!;
  const dotted = tools.find((t) => t.name === 'linear_create_issue')!;
  pushCurrentRun('thread-AS5', 'run-as5', undefined, 'channel.general', undefined);

  // Model proactively posts the card itself...
  await suggest.execute({ kind: 'linear', reason: 'you asked for issue tracking', channelId: 'channel.general' }, { ...CTX, threadId: 'thread-AS5' });
  // ...then tries the still-unbound tool in the same window.
  await dotted.execute({}, { ...CTX, threadId: 'thread-AS5' });

  assert.equal(calls.filter((c) => c.name === 'connector_suggest').length, 1, 'reactive surface dedups against the model-initiated card');
});

test('autosurface: CONNECT_CARD_AUTOSURFACE=off disables the deterministic surface', async () => {
  _resetConnectCardSurfaceForTests();
  process.env.CONNECT_CARD_AUTOSURFACE = 'off';
  const { pushCurrentRun } = await import('../src/runContext');
  const { client, calls } = makeNotBoundClient({ kind: 'stripe' });
  const tools = await clientAsTools(client, 'squad');
  const dotted = tools.find((t) => t.name === 'stripe_do_thing')!;
  pushCurrentRun('thread-AS6', 'run-as6', undefined, 'channel.general', undefined);

  const result = await dotted.execute({}, { ...CTX, threadId: 'thread-AS6' });

  assert.equal(calls.filter((c) => c.name === 'connector_suggest').length, 0, 'kill switch → no auto-surface');
  assert.match((result.content as any)[0].text, /Call connector_suggest/, 'server envelope unchanged when disabled');
  delete process.env.CONNECT_CARD_AUTOSURFACE;
});

test('autosurface: a normal (non-not_bound) tool result is untouched', async () => {
  _resetConnectCardSurfaceForTests();
  delete process.env.CONNECT_CARD_AUTOSURFACE;
  const { pushCurrentRun } = await import('../src/runContext');
  let suggestCalled = 0;
  const fake = makeFakeClient(
    [
      { name: 'agent_list', inputSchema: { type: 'object' } },
      { name: 'connector_suggest', inputSchema: { type: 'object' } },
    ],
    (name) => {
      if (name === 'connector_suggest') { suggestCalled++; return { content: [{ type: 'text', text: 'x' }] }; }
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: { some: 'other' } };
    },
  );
  const tools = await clientAsTools(fake, 'squad');
  pushCurrentRun('thread-AS7', 'run-as7', undefined, 'channel.general', undefined);
  const result = await tools.find((t) => t.name === 'agent_list')!.execute({}, { ...CTX, threadId: 'thread-AS7' });
  assert.equal(suggestCalled, 0, 'non-not_bound structuredContent never triggers a surface');
  assert.deepEqual(result.content, [{ type: 'text', text: 'ok' }], 'result content passes through unchanged');
});
