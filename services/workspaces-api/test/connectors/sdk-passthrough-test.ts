#!/usr/bin/env tsx
// WS-CONNECTORS-SDK — shared SDK-passthrough helper tests.
//
// resolveSdkMethod + makeSdkPassthroughAction back every SDK-backed connector's
// generic passthrough. These tests pin the method-resolution guards and the
// dispatch/unwrap contract independent of any specific provider.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveSdkMethod,
  makeSdkPassthroughAction,
} from '../../src/modules/connectors/sdkPassthrough';
import type { ConnectorActionContext } from '../../src/modules/connectors/types';

const ctx: ConnectorActionContext = {
  bindingId: 'b', workspaceId: 'w', principalId: 'p', credential: { token: 't' },
};

// ── resolveSdkMethod ────────────────────────────────────────────────────────

test('resolveSdkMethod: resolves a deep path to the function + its receiver', () => {
  const root = { a: { b: { c() { return 42; } } } };
  const { fn, thisArg } = resolveSdkMethod(root, 'a.b.c');
  assert.equal(typeof fn, 'function');
  assert.equal(fn.call(thisArg), 42);
});

test('resolveSdkMethod: preserves `this` (method uses sibling state)', () => {
  const root = { svc: { base: 10, add(this: { base: number }, n: number) { return this.base + n; } } };
  const { fn, thisArg } = resolveSdkMethod(root, 'svc.add');
  assert.equal((fn as (n: number) => number).call(thisArg, 5), 15);
});

test('resolveSdkMethod: empty path throws', () => {
  assert.throws(() => resolveSdkMethod({}, '   '), /empty/);
});

test('resolveSdkMethod: unknown intermediate segment names the gap', () => {
  assert.throws(() => resolveSdkMethod({ a: {} }, 'a.b.c'), /no 'b'/);
});

test('resolveSdkMethod: terminal non-function rejected', () => {
  assert.throws(() => resolveSdkMethod({ a: { b: 5 } }, 'a.b'), /not a callable method/);
});

test('resolveSdkMethod: __proto__ / constructor / _-prefixed refused', () => {
  assert.throws(() => resolveSdkMethod({}, '__proto__.x'), /illegal path segment/);
  assert.throws(() => resolveSdkMethod({ a: {} }, 'a.constructor'), /illegal method/);
  assert.throws(() => resolveSdkMethod({ _secret: { x() {} } }, '_secret.x'), /illegal path segment/);
});

// ── makeSdkPassthroughAction ──────────────────────────────────────────────────

test('makeSdkPassthroughAction: dispatches method with params, default identity unwrap', async () => {
  const seen: unknown[] = [];
  const action = makeSdkPassthroughAction({
    name: 'thing_api',
    description: 'x',
    getClient: () => ({ res: { do(arg: unknown) { seen.push(arg); return { ok: 1 }; } } }),
  });
  const out = await action.handler({ method: 'res.do', params: { a: 1 } }, ctx);
  assert.deepEqual(seen[0], { a: 1 });
  assert.deepEqual(out.data, { ok: 1 });
});

test('makeSdkPassthroughAction: unwrap pulls payload from response envelope', async () => {
  const action = makeSdkPassthroughAction({
    name: 'thing_api',
    description: 'x',
    getClient: () => ({ res: { do() { return { data: { v: 9 }, status: 200 }; } } }),
    unwrap: (raw) => (raw as { data: unknown }).data,
  });
  const out = await action.handler({ method: 'res.do' }, ctx);
  assert.deepEqual(out.data, { v: 9 });
});

test('makeSdkPassthroughAction: awaits async SDK methods', async () => {
  const action = makeSdkPassthroughAction({
    name: 'thing_api',
    description: 'x',
    getClient: () => ({ res: { async do() { return { data: 'async-ok' }; } } }),
    unwrap: (raw) => (raw as { data: unknown }).data,
  });
  const out = await action.handler({ method: 'res.do' }, ctx);
  assert.equal(out.data, 'async-ok');
});

test('makeSdkPassthroughAction: widget builder receives method + data', async () => {
  const action = makeSdkPassthroughAction({
    name: 'thing_api',
    description: 'x',
    getClient: () => ({ res: { do() { return { v: 1 }; } } }),
    widget: (method, data) => ({ method, data }),
  });
  const out = await action.handler({ method: 'res.do' }, ctx);
  assert.deepEqual(out.widget, { method: 'res.do', data: { v: 1 } });
});

test('makeSdkPassthroughAction: input schema rejects missing method', () => {
  const action = makeSdkPassthroughAction({ name: 'x', description: 'x', getClient: () => ({}) });
  assert.equal(action.inputSchema.safeParse({}).success, false);
  assert.equal(action.inputSchema.safeParse({ method: 'a.b' }).success, true);
});

test('makeSdkPassthroughAction: args[] dispatches positional-signature methods', async () => {
  let seen: unknown[] = [];
  const action = makeSdkPassthroughAction({
    name: 'thing_api',
    description: 'x',
    getClient: () => ({ res: { retrieve(...a: unknown[]) { seen = a; return { ok: 1 }; } } }),
  });
  await action.handler({ method: 'res.retrieve', args: ['id_123', { expand: ['x'] }] }, ctx);
  assert.deepEqual(seen, ['id_123', { expand: ['x'] }]);
});

test('makeSdkPassthroughAction: args[] wins over params when both present', async () => {
  let seen: unknown[] = [];
  const action = makeSdkPassthroughAction({
    name: 'thing_api',
    description: 'x',
    getClient: () => ({ res: { f(...a: unknown[]) { seen = a; return {}; } } }),
  });
  await action.handler({ method: 'res.f', args: [1, 2], params: { ignored: true } }, ctx);
  assert.deepEqual(seen, [1, 2]);
});
