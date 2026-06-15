#!/usr/bin/env tsx
// Layer A — ToolRegistry unit tests.
//
// Locks the in-process tool dispatch contract that every engine (claude/codex)
// will sit on top of after the WS-RUNTIME-cli-less-engines migration. The behaviors guarded
// here are the load-bearing ones: register/has/get/list, dispatch with isError fallback,
// duplicate-name rejection, and Anthropic API schema serialization including cache_control
// breakpoint placement (D-CLI-6: cache_control on the LAST tools[] entry only).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '@nomik/agent-engine';
import type { Tool, ToolCtx } from '@nomik/agent-engine';
import { textResult, errorResult } from '@nomik/agent-engine';

const NOOP_CTX: ToolCtx = {
  agentId: 'agent-test',
  threadId: 'thread-test',
  workspaceId: 'ws-test',
  toolUseId: 'tu_test',
  cwd: '/tmp',
  memDir: '/tmp/mem',
};

function makeTool(name: string, opts: Partial<Tool> = {}): Tool {
  return {
    name,
    description: opts.description ?? `Test tool ${name}`,
    inputSchema: opts.inputSchema ?? { type: 'object', properties: {} },
    serverTool: opts.serverTool,
    apiOverride: opts.apiOverride,
    execute: opts.execute ?? (async () => textResult(`ran ${name}`)),
  };
}

test('register + has + get + list', () => {
  const r = new ToolRegistry();
  assert.equal(r.size(), 0);
  assert.equal(r.has('Read'), false);
  assert.equal(r.get('Read'), undefined);

  const Read = makeTool('Read');
  r.register(Read);
  assert.equal(r.size(), 1);
  assert.equal(r.has('Read'), true);
  assert.equal(r.get('Read'), Read);
  assert.deepEqual(r.list(), [Read]);
});

test('registerAll preserves order', () => {
  const r = new ToolRegistry();
  const tools = [makeTool('A'), makeTool('B'), makeTool('C')];
  r.registerAll(tools);
  assert.deepEqual(r.list().map((t) => t.name), ['A', 'B', 'C']);
});

test('duplicate name throws', () => {
  const r = new ToolRegistry();
  r.register(makeTool('Read'));
  assert.throws(
    () => r.register(makeTool('Read')),
    /duplicate registration for tool 'Read'/,
  );
});

test('execute dispatches to the tool', async () => {
  const r = new ToolRegistry();
  r.register(makeTool('Echo', { execute: async (input) => textResult(`got ${JSON.stringify(input)}`) }));
  const result = await r.execute('Echo', { x: 1 }, NOOP_CTX);
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.content, [{ type: 'text', text: 'got {"x":1}' }]);
});

test('execute returns isError when tool is not registered', async () => {
  const r = new ToolRegistry();
  r.register(makeTool('A'));
  const result = await r.execute('Missing', {}, NOOP_CTX);
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /Tool 'Missing' is not registered/);
  assert.match(JSON.stringify(result.content), /Available: A/);
});

test('execute catches thrown errors as isError', async () => {
  const r = new ToolRegistry();
  r.register(makeTool('Boom', { execute: async () => { throw new Error('kaboom'); } }));
  const result = await r.execute('Boom', {}, NOOP_CTX);
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /Tool 'Boom' threw: kaboom/);
});

test('execute rejects server tools (defensive guard)', async () => {
  const r = new ToolRegistry();
  r.register(makeTool('web_search', { serverTool: true, apiOverride: { type: 'web_search_20260209', name: 'web_search' } }));
  const result = await r.execute('web_search', {}, NOOP_CTX);
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /Anthropic server tool/);
});

test('toApiSchema: empty registry returns empty array', () => {
  const r = new ToolRegistry();
  assert.deepEqual(r.toApiSchema(), []);
});

test('toApiSchema: in-process tool serializes with name + description + sanitized schema', () => {
  const r = new ToolRegistry();
  r.register(makeTool('Read', {
    description: 'Read a file',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  }));
  const defs = r.toApiSchema();
  assert.equal(defs.length, 1);
  assert.equal(defs[0].name, 'Read');
  assert.equal(defs[0].description, 'Read a file');
  // strict mode is OFF — Anthropic's strict requires every property to be required, which
  // breaks tools with optional inputs (Read.offset/limit, Edit.replace_all, etc.).
  assert.equal(defs[0].strict, undefined);
  assert.deepEqual(defs[0].input_schema, { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] });
});

test('toApiSchema: strips Anthropic-unsupported JSON Schema keywords (minimum/maxLength/etc.)', () => {
  const r = new ToolRegistry();
  r.register(makeTool('Read', {
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        offset: { type: 'integer', minimum: 1, maximum: 1000 },
        text: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[a-z]+$' },
        items: { type: 'array', minItems: 1, maxItems: 10, uniqueItems: true, items: { type: 'string' } },
        count: { type: 'number', exclusiveMinimum: 0, multipleOf: 2 },
      },
      required: ['offset'],
    },
  }));
  const defs = r.toApiSchema();
  const schema = defs[0].input_schema as { properties: Record<string, Record<string, unknown>>; additionalProperties?: unknown; required?: unknown };
  // Stripped:
  assert.equal(schema.properties.offset.minimum, undefined);
  assert.equal(schema.properties.offset.maximum, undefined);
  assert.equal(schema.properties.text.minLength, undefined);
  assert.equal(schema.properties.text.maxLength, undefined);
  assert.equal(schema.properties.text.pattern, undefined);
  assert.equal(schema.properties.items.minItems, undefined);
  assert.equal(schema.properties.items.maxItems, undefined);
  assert.equal(schema.properties.items.uniqueItems, undefined);
  assert.equal(schema.properties.count.exclusiveMinimum, undefined);
  assert.equal(schema.properties.count.multipleOf, undefined);
  // Kept (structural / supported by Anthropic):
  assert.equal(schema.properties.offset.type, 'integer');
  assert.equal(schema.properties.text.type, 'string');
  assert.equal(schema.properties.items.type, 'array');
  assert.deepEqual(schema.properties.items.items, { type: 'string' });
  assert.deepEqual(schema.required, ['offset']);
  assert.equal(schema.additionalProperties, false);
});

test('toApiSchema: server tool uses apiOverride verbatim (no schema/description added)', () => {
  const r = new ToolRegistry();
  r.register(makeTool('web_search', {
    serverTool: true,
    apiOverride: { type: 'web_search_20260209', name: 'web_search', max_uses: 5 },
  }));
  const defs = r.toApiSchema();
  assert.equal(defs.length, 1);
  assert.deepEqual(defs[0], { type: 'web_search_20260209', name: 'web_search', max_uses: 5 });
  assert.equal('strict' in defs[0], false);
  assert.equal('input_schema' in defs[0], false);
});

test('toApiSchema cacheTail: places cache_control on the LAST entry only', () => {
  const r = new ToolRegistry();
  r.registerAll([makeTool('A'), makeTool('B'), makeTool('C')]);
  const defs = r.toApiSchema({ cacheTail: { type: 'ephemeral', ttl: '1h' } });
  assert.equal(defs.length, 3);
  assert.equal(defs[0].cache_control, undefined);
  assert.equal(defs[1].cache_control, undefined);
  assert.deepEqual(defs[2].cache_control, { type: 'ephemeral', ttl: '1h' });
});

test('toApiSchema cacheTail: omitted = no cache_control anywhere', () => {
  const r = new ToolRegistry();
  r.registerAll([makeTool('A'), makeTool('B')]);
  const defs = r.toApiSchema();
  assert.equal(defs[0].cache_control, undefined);
  assert.equal(defs[1].cache_control, undefined);
});

test('toApiSchema cacheTail: works with mixed in-process + server tools', () => {
  const r = new ToolRegistry();
  r.register(makeTool('Read'));
  r.register(makeTool('web_search', {
    serverTool: true,
    apiOverride: { type: 'web_search_20260209', name: 'web_search' },
  }));
  const defs = r.toApiSchema({ cacheTail: { type: 'ephemeral', ttl: '5m' } });
  assert.equal(defs.length, 2);
  assert.equal(defs[0].cache_control, undefined);
  // Server tool's apiOverride is verbatim PLUS we tack on cache_control to the last entry.
  assert.deepEqual(defs[1].cache_control, { type: 'ephemeral', ttl: '5m' });
});

test('helpers: textResult shape', () => {
  const r = textResult('hello');
  assert.deepEqual(r.content, [{ type: 'text', text: 'hello' }]);
  assert.equal(r.isError, undefined);
});

test('helpers: textResult with isError', () => {
  const r = textResult('oops', { isError: true });
  assert.equal(r.isError, true);
});

test('helpers: errorResult always isError', () => {
  const r = errorResult('bad');
  assert.equal(r.isError, true);
  assert.deepEqual(r.content, [{ type: 'text', text: 'bad' }]);
});

// ── PERF-HOT-PATH §5.4 — toApiSchema result cache ────────────────────────────

test('toApiSchema cache: hit returns identity-equal array (no recompute)', () => {
  const r = new ToolRegistry();
  r.registerAll([
    makeTool('A'),
    makeTool('B'),
  ]);
  const a = r.toApiSchema({ cacheTail: { type: 'ephemeral', ttl: '1h' } });
  const b = r.toApiSchema({ cacheTail: { type: 'ephemeral', ttl: '1h' } });
  assert.strictEqual(a, b, 'second call must return the SAME array reference');
});

test('toApiSchema cache: register() invalidates', () => {
  const r = new ToolRegistry();
  r.register(makeTool('A'));
  const a = r.toApiSchema();
  r.register(makeTool('B'));
  const b = r.toApiSchema();
  assert.notStrictEqual(a, b, 'register must bust the cache');
  assert.equal(b.length, 2);
});

test('toApiSchema cache: unregister() invalidates', () => {
  const r = new ToolRegistry();
  r.registerAll([makeTool('A'), makeTool('B')]);
  const a = r.toApiSchema();
  r.unregister('B');
  const b = r.toApiSchema();
  assert.notStrictEqual(a, b, 'unregister must bust the cache');
  assert.equal(b.length, 1);
});

test('toApiSchema cache: same eager Set reference → hit', () => {
  const r = new ToolRegistry();
  r.registerAll([makeTool('A'), makeTool('B')]);
  const eager = new Set(['A']);
  const a = r.toApiSchema({ eager });
  const b = r.toApiSchema({ eager });
  assert.strictEqual(a, b, 'same Set ref → same result ref');
});

test('toApiSchema cache: different eager Set instance → miss (identity-keyed, not content)', () => {
  const r = new ToolRegistry();
  r.registerAll([makeTool('A'), makeTool('B')]);
  const a = r.toApiSchema({ eager: new Set(['A']) });
  const b = r.toApiSchema({ eager: new Set(['A']) });
  assert.notStrictEqual(a, b, 'fresh Set instance must miss the cache — identity-keyed by design (engine reassigns eagerSet on hot-load)');
});

test('toApiSchema cache: function-form eager bypasses cache (back-compat)', () => {
  const r = new ToolRegistry();
  r.registerAll([makeTool('A'), makeTool('B')]);
  const pred = (n: string) => n === 'A';
  const a = r.toApiSchema({ eager: pred });
  const b = r.toApiSchema({ eager: pred });
  assert.notStrictEqual(a, b, 'function-form bypasses cache — closures can\'t be identity-keyed safely');
});

test('toApiSchema cache: TOOL_SCHEMA_CACHE_DISABLE=1 bypasses cache', () => {
  const r = new ToolRegistry();
  r.registerAll([makeTool('A'), makeTool('B')]);
  const prev = process.env.TOOL_SCHEMA_CACHE_DISABLE;
  process.env.TOOL_SCHEMA_CACHE_DISABLE = '1';
  try {
    const a = r.toApiSchema({ cacheTail: { type: 'ephemeral', ttl: '1h' } });
    const b = r.toApiSchema({ cacheTail: { type: 'ephemeral', ttl: '1h' } });
    assert.notStrictEqual(a, b, 'ENV kill-switch must disable cache (operator rollback path)');
  } finally {
    if (prev === undefined) delete process.env.TOOL_SCHEMA_CACHE_DISABLE;
    else process.env.TOOL_SCHEMA_CACHE_DISABLE = prev;
  }
});

test('toApiSchema cache: hot-load simulation (register + new eagerSet identity) invalidates', () => {
  const r = new ToolRegistry();
  r.registerAll([makeTool('Read'), makeTool('send_message')]);
  let eagerSet: ReadonlySet<string> = new Set(['Read', 'send_message']);
  const a = r.toApiSchema({ eager: eagerSet, cacheTail: { type: 'ephemeral', ttl: '1h' } });
  // Simulate connector hot-load: registry mutates AND eagerSet is reassigned to
  // a new Set (mirrors reconcileMcpTools in claude.engine.ts which always
  // constructs a fresh Set on tools/list_changed).
  r.register(makeTool('gmail_send'));
  eagerSet = new Set(['Read', 'send_message']);
  const b = r.toApiSchema({ eager: eagerSet, cacheTail: { type: 'ephemeral', ttl: '1h' } });
  assert.notStrictEqual(a, b);
  assert.equal(b.length, 3);
  const gmailEntry = b.find((t) => (t as { name?: string }).name === 'gmail_send') as { defer_loading?: boolean } | undefined;
  assert.ok(gmailEntry, 'new tool must appear in schema');
  assert.equal(gmailEntry!.defer_loading, true, 'tool not in eagerSet must be deferred');
});
