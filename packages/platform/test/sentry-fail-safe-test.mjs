#!/usr/bin/env node
// Sentry FAIL-SAFE regression — locks the invariant that a Sentry SDK fault
// (bad trace data, internal exception, init race) NEVER blocks a real
// operation: NATS message handlers keep processing, NATS publishes keep firing,
// trace-header injection silently drops trace context but never throws.
//
// Strategy: ESM module namespaces are sealed, so we use `node:test`'s
// `mock.module` to inject a controllable `@sentry/node` stub BEFORE dynamic-
// importing the helpers. Each test mutates the stub's methods to simulate an
// SDK fault, then asserts the helper's body() / publish() still ran. The stub
// is reset to pass-through between tests so failures don't cascade.
//
// Reference: docs/specs/OBSERVABILITY-AND-LOG-HYGIENE.md §6 (observability is
// best-effort; the app's primary function dominates).
//
// Usage: pnpm --filter @nomik/platform run test:sentry-fail-safe

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

// ESM module namespaces are sealed — we can't monkey-patch @sentry/node's
// exports. Use `mock.module` (Node 22+) to inject a controllable stub BEFORE
// importing the helpers (so the helpers bind to our stub, not the real SDK).
//
// The stub is reset to PASS-THROUGH defaults between tests; each test
// overrides specific methods to simulate a Sentry SDK fault.
const sentryStub = {
  continueTrace: (_ctx, cb) => cb(),
  startSpan: (_opts, cb) => cb(),
  getTraceData: () => ({}),
  captureException: () => { /* */ },
  setupExpressErrorHandler: () => { /* */ },
  captureMessage: () => { /* */ },
  init: () => { /* */ },
};
mock.module('@sentry/node', { namedExports: sentryStub });
mock.module('@sentry/profiling-node', { namedExports: { nodeProfilingIntegration: () => ({}) } });

// Dynamic import AFTER the mock so the helpers see our stubbed Sentry.
const { withNatsTrace, currentTraceHeaders, jsPublishWithTrace } = await import('../dist/index.js');

function resetStub() {
  sentryStub.continueTrace = (_ctx, cb) => cb();
  sentryStub.startSpan = (_opts, cb) => cb();
  sentryStub.getTraceData = () => ({});
  sentryStub.captureException = () => { /* */ };
}

function makeMsg(subject = 't.ws.agents.activity.x') {
  return {
    subject,
    headers: {
      get: (n) => ({ 'sentry-trace': 'ab-cd-1', baggage: 'k=v' })[n],
      set() { /* */ },
    },
  };
}

// ── withNatsTrace ─────────────────────────────────────────────────────────────

test('withNatsTrace: body still runs when continueTrace throws synchronously', async () => {
  try {
    sentryStub.continueTrace = () => { throw new Error('simulated Sentry SDK fault'); };
    sentryStub.captureException = () => { /* swallow so we test the helper, not Sentry */ };
    let bodyRan = false;
    const result = await withNatsTrace(makeMsg(), 'test.handler', async () => {
      bodyRan = true;
      return 'OK';
    });
    assert.equal(bodyRan, true, 'body must execute even when continueTrace throws');
    assert.equal(result, 'OK', 'body return value must propagate');
  } finally { resetStub(); }
});

test('withNatsTrace: body still runs when startSpan throws synchronously', async () => {
  try {
    // continueTrace returns its callback's result; we let it run normally
    sentryStub.startSpan = () => { throw new Error('simulated Sentry SDK fault'); };
    sentryStub.captureException = () => { /* */ };
    let bodyRan = false;
    const result = await withNatsTrace(makeMsg(), 'test.handler', async () => {
      bodyRan = true;
      return 42;
    });
    assert.equal(bodyRan, true);
    assert.equal(result, 42);
  } finally { resetStub(); }
});

test('withNatsTrace: body errors propagate, NOT swallowed (body ran once, not twice)', async () => {
  try {
    // Use real Sentry pass-through; body throws.
    let callCount = 0;
    let caught = null;
    try {
      await withNatsTrace(makeMsg(), 'test.handler', async () => {
        callCount++;
        throw new Error('body-error');
      });
    } catch (e) { caught = e; }
    assert.equal(callCount, 1, 'body must NOT be re-executed when it threw itself');
    assert.ok(caught instanceof Error && caught.message === 'body-error', 'body error must propagate');
  } finally { resetStub(); }
});

test('withNatsTrace: malformed msg.headers does not throw (cross-SDK-version safety)', async () => {
  try {
    sentryStub.captureException = () => { /* */ };
    const badMsg = {
      subject: 't.ws.agents.activity.x',
      headers: { get: () => { throw new Error('weird SDK quirk'); } },
    };
    let bodyRan = false;
    await withNatsTrace(badMsg, 'test.handler', async () => { bodyRan = true; });
    assert.equal(bodyRan, true, 'header-read failure must not block message handling');
  } finally { resetStub(); }
});

// ── currentTraceHeaders ───────────────────────────────────────────────────────

test('currentTraceHeaders: getTraceData throws → returns input headers unchanged', () => {
  try {
    sentryStub.getTraceData = () => { throw new Error('simulated SDK fault'); };
    const headers = {
      _e: new Map(),
      get(n) { return this._e.get(n); },
      set(n, v) { this._e.set(n, v); },
    };
    headers.set('existing-key', 'kept');
    const out = currentTraceHeaders(headers);
    assert.equal(out, headers, 'must return the SAME headers reference (mutator contract)');
    assert.equal(out.get('existing-key'), 'kept', 'existing entries must survive');
    assert.equal(out.get('sentry-trace'), undefined, 'no trace context injected when SDK throws');
  } finally { resetStub(); }
});

// ── jsPublishWithTrace ────────────────────────────────────────────────────────

test('jsPublishWithTrace: publish still runs when getTraceData throws', async () => {
  try {
    sentryStub.getTraceData = () => { throw new Error('simulated SDK fault'); };
    let publishCalls = 0;
    let lastHeaders;
    const fakeJs = {
      publish: async (_subject, _payload, opts) => {
        publishCalls++;
        lastHeaders = opts?.headers;
        return { seq: 1 };
      },
    };
    const result = await jsPublishWithTrace(fakeJs, 'test.subject', new Uint8Array([1, 2, 3]));
    assert.equal(publishCalls, 1, 'publish must execute');
    assert.equal(lastHeaders, undefined, 'no headers injected when Sentry fails — publish is un-traced');
    assert.deepEqual(result, { seq: 1 });
  } finally { resetStub(); }
});

test('jsPublishWithTrace: caller-provided headers preserved even when SDK throws', async () => {
  try {
    sentryStub.getTraceData = () => { throw new Error('simulated SDK fault'); };
    const callerHeaders = {
      _e: new Map([['x-idempotency-key', 'abc-123']]),
      get(n) { return this._e.get(n); },
      set(n, v) { this._e.set(n, v); },
    };
    let receivedHeaders;
    const fakeJs = {
      publish: async (_s, _p, opts) => { receivedHeaders = opts?.headers; return {}; },
    };
    await jsPublishWithTrace(fakeJs, 'test.subject', new Uint8Array(), { headers: callerHeaders });
    assert.equal(receivedHeaders, callerHeaders, 'caller headers reference must survive');
    assert.equal(receivedHeaders.get('x-idempotency-key'), 'abc-123', 'caller entries must survive');
  } finally { resetStub(); }
});

// REGRESSION — the lazy-construct headers path MUST produce a real nats MsgHdrs
// (which has an `encode()` method nats.js calls when serializing onto the
// wire), not a structural shim. The shim variant crashed every
// jsPublishWithTrace-without-headers publish with "hdrs.encode is not a
// function" whenever Sentry had a trace active — silently killing
// ApprovalNotifier's inbox publish and leaving operators with "I approved it
// but nothing happened" UX.
// REGRESSION CONTRACT — nats.headers() must produce a real MsgHdrs that
// includes an encode() method. The jsPublishWithTrace lazy-construct branch
// (when Sentry has trace context AND the caller passed no headers) feeds the
// constructed headers into nats.js's publish(), which internally calls
// `headers.encode()` to serialize onto the wire. An earlier implementation
// used a structural shim {_entries, get, set} that crashed every
// jsPublishWithTrace-without-headers publish with "hdrs.encode is not a
// function" the moment Sentry had a trace active — silently killing
// ApprovalNotifier inbox publishes and leaving operators with "I approved it
// but nothing happened" UX. This contract test guards the fix: the publisher
// helper depends on nats's real headers factory and that factory must keep
// shipping a MsgHdrs whose encode() is a function.
test('nats.headers() contract: must expose get / set / encode (regression for hdrs.encode crash)', async () => {
  const { headers: natsHeaders } = await import('nats');
  const h = natsHeaders();
  assert.equal(typeof h.get, 'function', 'MsgHdrs.get must be a function');
  assert.equal(typeof h.set, 'function', 'MsgHdrs.set must be a function');
  assert.equal(typeof h.encode, 'function',
    'MsgHdrs.encode must be a function — nats.js publish() calls it to serialize headers on the wire; an object without encode() crashes the publish');
  h.set('sentry-trace', 'ab-cd-1');
  assert.equal(h.get('sentry-trace'), 'ab-cd-1', 'set/get round-trip works');
});
