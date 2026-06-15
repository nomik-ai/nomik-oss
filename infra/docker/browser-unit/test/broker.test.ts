import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { PolicyBroker } from '../src/broker.js';
import { TokenStore } from '../src/tokens.js';
import { AutoApproveGate, DenyGate } from '../src/gate.js';
import type { CaptureRequest, CaptureResult, CaptureSink, Cdp, CdpEvent, Gate } from '../src/types.js';

// A mock CDP transport: canned DOM for the resolve chain + records dispatched input.
// No real Chrome — the broker's gate/token/TOCTOU logic is what we exercise.
class MockCdp implements Cdp {
  readonly dispatched: Record<string, unknown>[] = [];
  found = true;
  backendNodeId = 42;
  quad = [10, 10, 30, 10, 30, 30, 10, 30]; // a 20x20 box at (10,10)
  fieldValue = 'sk-secret-key-xyz'; // what _captureValue reads off the resolved node
  async send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    switch (method) {
      case 'DOM.getDocument': return { root: { nodeId: 1 } } as T;
      case 'DOM.querySelector': return { nodeId: this.found ? 11 : 0 } as T;
      case 'DOM.describeNode': return { node: { backendNodeId: this.backendNodeId } } as T;
      case 'DOM.getBoxModel':
        // backendNodeId addressing: a removed node makes getBoxModel throw (→ approved-element-gone).
        if (!this.found) throw new Error('No node with given id found');
        return { model: { content: this.quad } } as T;
      case 'DOM.getOuterHTML': return { outerHTML: '<button id="pay">Pay</button>' } as T;
      case 'DOM.resolveNode': return { object: { objectId: 'obj-1' } } as T;
      case 'Runtime.callFunctionOn': return { result: { value: this.fieldValue } } as T;
      case 'Page.getLayoutMetrics': return { layoutViewport: { clientWidth: 800, clientHeight: 600 } } as T;
      case 'Nomik.fetch': this.dispatched.push({ method, ...params }); return { status: 200, contentType: 'text/csv', body: 'name,email\nAda,ada@x.test' } as T;
      case 'Nomik.getDownload': this.dispatched.push({ method }); return { filename: 'export.csv', contentType: 'text/csv', status: 200, body: 'name\nAda', truncated: false } as T;
      case 'Input.dispatchMouseEvent':
      case 'Input.insertText':
      case 'Page.navigate':
        this.dispatched.push({ method, ...params }); return {} as T;
      default: return {} as T; // enable/disable/etc.
    }
  }
  onEvent(_h: (e: CdpEvent) => void): void { /* mock emits nothing */ }
  close(): void { /* noop */ }
}

// Records what the broker hands it — proves the secret leaves via the SINK, not the RPC.
class RecordingSink implements CaptureSink {
  readonly received: CaptureRequest[] = [];
  constructor(private readonly result: CaptureResult = { ok: true, bindingId: 'binding-1' }) {}
  async send(req: CaptureRequest): Promise<CaptureResult> {
    this.received.push(req);
    return this.result;
  }
}

interface Harness {
  mock: MockCdp;
  rpc: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

async function harness(gate: Gate = new AutoApproveGate(), sink?: CaptureSink): Promise<Harness> {
  const mock = new MockCdp();
  const broker = new PolicyBroker(mock, { gate, tokens: new TokenStore(), sink });
  const port = await broker.start(0);
  const client = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((r, j) => { client.once('open', () => r()); client.once('error', j); });
  let nextId = 1;
  const waiters = new Map<number | string, (m: Record<string, unknown>) => void>();
  client.on('message', (d: WebSocket.RawData) => {
    const m = JSON.parse(d.toString()) as Record<string, unknown>;
    const id = m.id as number | string | undefined;
    if (id !== undefined && waiters.has(id)) { waiters.get(id)!(m); waiters.delete(id); }
  });
  const rpc = (payload: Record<string, unknown>): Promise<Record<string, unknown>> => new Promise((resolve) => {
    const id = (payload.id as number | undefined) ?? nextId++;
    waiters.set(id, resolve);
    client.send(JSON.stringify({ ...payload, id }));
  });
  const close = async (): Promise<void> => { client.close(); broker.close(); };
  return { mock, rpc, close };
}

function errCode(reply: Record<string, unknown>): string | undefined {
  return (reply.error as { code?: string } | undefined)?.code;
}
function errMsg(reply: Record<string, unknown>): string {
  return (reply.error as { message?: string } | undefined)?.message ?? '';
}

test('a read is forwarded without a token', async () => {
  const h = await harness();
  try {
    const r = await h.rpc({ method: 'DOM.getDocument' });
    assert.ok(r.result, 'read should return a result');
    assert.equal(r.error, undefined);
  } finally { await h.close(); }
});

test('Runtime.evaluate (arbitrary JS) is always rejected — no cookie exfil', async () => {
  const h = await harness();
  try {
    const r = await h.rpc({ method: 'Runtime.evaluate', params: { expression: 'document.cookie' } });
    assert.equal(errCode(r), 'broker-dangerous');
  } finally { await h.close(); }
});

test('a write WITHOUT a token is rejected AND the click side-effect does not fire', async () => {
  const h = await harness();
  try {
    const r = await h.rpc({ method: 'Input.dispatchMouseEvent', params: { x: 20, y: 20 } });
    assert.equal(errCode(r), 'broker-no-token');
    assert.equal(h.mock.dispatched.length, 0, 'no mouse event should have been dispatched');
  } finally { await h.close(); }
});

test('mint → valid node-bound token → exactly one click fires; replay rejected (single-use)', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'click', selector: '#pay' } });
    assert.equal(m.ok, true);
    const token = m.token as string;
    const coords = m.coords as { x: number; y: number };
    assert.deepEqual(coords, { x: 20, y: 20 });

    const click = await h.rpc({ method: 'Input.dispatchMouseEvent', params: { x: coords.x, y: coords.y }, _gate: token });
    assert.equal((click.result as { dispatched?: string } | undefined)?.dispatched, 'click');
    assert.equal(h.mock.dispatched.length, 3, 'move + press + release');

    const replay = await h.rpc({ method: 'Input.dispatchMouseEvent', params: { x: coords.x, y: coords.y }, _gate: token });
    assert.match(errMsg(replay), /token-already-used/);
    assert.equal(h.mock.dispatched.length, 3, 'replay must not dispatch again');
  } finally { await h.close(); }
});

test('TOCTOU: a token does not fire if the approved node changed', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'click', selector: '#pay' } });
    const token = m.token as string;
    h.mock.backendNodeId = 99; // the DOM node was swapped after approval
    const click = await h.rpc({ method: 'Input.dispatchMouseEvent', params: { x: 20, y: 20 }, _gate: token });
    assert.match(errMsg(click), /node-changed/);
    assert.equal(h.mock.dispatched.length, 0);
  } finally { await h.close(); }
});

test('a token bound to a node cannot click off-target (wrong-node / TOCTOU)', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'click', selector: '#pay' } });
    const token = m.token as string;
    const click = await h.rpc({ method: 'Input.dispatchMouseEvent', params: { x: 999, y: 999 }, _gate: token });
    assert.match(errMsg(click), /off-target/);
    assert.equal(h.mock.dispatched.length, 0);
  } finally { await h.close(); }
});

test('an UNKNOWN method is treated as a write (needs a token)', async () => {
  const h = await harness();
  try {
    const r = await h.rpc({ method: 'Some.futureCommand', params: {} });
    assert.equal(errCode(r), 'broker-no-token');
  } finally { await h.close(); }
});

test('the gate can DENY a mint (no token issued)', async () => {
  const h = await harness(new DenyGate());
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'click', selector: '#pay' } });
    assert.equal(m.ok, false);
    assert.match(m.error as string, /gate denied/);
  } finally { await h.close(); }
});

test('navigate: a url-bound token drives Page.navigate to the approved url', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'navigate', url: 'https://example.test/x' } });
    assert.equal(m.ok, true);
    const token = m.token as string;
    const r = await h.rpc({ method: 'Page.navigate', params: { url: 'https://example.test/x' }, _gate: token });
    assert.equal((r.result as { dispatched?: string } | undefined)?.dispatched, 'navigate');
    assert.ok(h.mock.dispatched.some((d) => d.method === 'Page.navigate' && d.url === 'https://example.test/x'));
  } finally { await h.close(); }
});

test('navigate: a token bound to one url cannot navigate elsewhere', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'navigate', url: 'https://good.test/' } });
    const token = m.token as string;
    const r = await h.rpc({ method: 'Page.navigate', params: { url: 'https://evil.test/' }, _gate: token });
    assert.match(errMsg(r), /url mismatch/);
    assert.equal(h.mock.dispatched.filter((d) => d.method === 'Page.navigate').length, 0);
  } finally { await h.close(); }
});

test('type: a node+text token focuses the field then inserts EXACTLY the approved text', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'type', selector: '#pay', text: 'hello' } });
    assert.equal(m.ok, true);
    const token = m.token as string;
    const r = await h.rpc({ method: 'Input.insertText', params: { text: 'hello' }, _gate: token });
    assert.equal((r.result as { dispatched?: string } | undefined)?.dispatched, 'type');
    assert.equal((r.result as { chars?: number } | undefined)?.chars, 5);
    assert.ok(h.mock.dispatched.some((d) => d.method === 'Input.insertText' && d.text === 'hello'));
    assert.ok(h.mock.dispatched.some((d) => d.method === 'Input.dispatchMouseEvent'), 'should focus the field first');
  } finally { await h.close(); }
});

test('type: cannot insert any text other than the approved string', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'type', selector: '#pay', text: 'hello' } });
    const token = m.token as string;
    const r = await h.rpc({ method: 'Input.insertText', params: { text: 'evil-script' }, _gate: token });
    assert.match(errMsg(r), /text mismatch/);
    assert.equal(h.mock.dispatched.filter((d) => d.method === 'Input.insertText').length, 0);
  } finally { await h.close(); }
});

test('cross-kind: a click token cannot drive a navigate (action-mismatch)', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'click', selector: '#pay' } });
    const token = m.token as string;
    const r = await h.rpc({ method: 'Page.navigate', params: { url: 'https://x.test/' }, _gate: token });
    assert.match(errMsg(r), /action-mismatch/);
  } finally { await h.close(); }
});

// ── SOTA: act-by-ref (backendNodeId addressing) + scroll ─────────────────────────────
test('act-by-ref: a click minted by backendNodeId fires exactly one click on that node', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'click', backendNodeId: 42 } });
    assert.equal(m.ok, true);
    assert.equal(m.backendNodeId, 42);
    const coords = m.coords as { x: number; y: number };
    assert.deepEqual(coords, { x: 20, y: 20 });
    const click = await h.rpc({ method: 'Input.dispatchMouseEvent', params: { x: coords.x, y: coords.y }, _gate: m.token as string });
    assert.equal((click.result as { dispatched?: string } | undefined)?.dispatched, 'click');
    assert.equal(h.mock.dispatched.length, 3, 'move + press + release');
  } finally { await h.close(); }
});

test('act-by-ref: a ref token does NOT fire if the node was removed (TOCTOU, approved-element-gone)', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'click', backendNodeId: 42 } });
    const token = m.token as string;
    h.mock.found = false; // the node was removed after approval → getBoxModel throws
    const click = await h.rpc({ method: 'Input.dispatchMouseEvent', params: { x: 20, y: 20 }, _gate: token });
    assert.match(errMsg(click), /approved-element-gone/);
    assert.equal(h.mock.dispatched.length, 0);
  } finally { await h.close(); }
});

test('act-by-ref: a ref token cannot click off the bound node (off-target)', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'click', backendNodeId: 42 } });
    const click = await h.rpc({ method: 'Input.dispatchMouseEvent', params: { x: 999, y: 999 }, _gate: m.token as string });
    assert.match(errMsg(click), /off-target/);
    assert.equal(h.mock.dispatched.length, 0);
  } finally { await h.close(); }
});

test('scroll: a low-risk token dispatches a mouseWheel at the viewport center with the approved delta', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'scroll', dy: 600 } });
    assert.equal(m.ok, true);
    const r = await h.rpc({ method: 'Input.dispatchMouseEvent', params: {}, _gate: m.token as string });
    assert.equal((r.result as { dispatched?: string } | undefined)?.dispatched, 'scroll');
    const wheel = h.mock.dispatched.find((d) => d.type === 'mouseWheel');
    assert.ok(wheel, 'a mouseWheel event should fire');
    assert.equal(wheel?.deltaY, 600);
    assert.equal(wheel?.x, 400); // 800/2 — broker-controlled, not agent-supplied
    assert.equal(wheel?.y, 300);
  } finally { await h.close(); }
});

test('scroll: a zero delta is rejected at mint', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'scroll', dy: 0, dx: 0 } });
    assert.equal(m.ok, false);
    assert.match(m.error as string, /non-zero/);
  } finally { await h.close(); }
});

test('scroll: the gate can DENY a scroll (unknown mode fails closed)', async () => {
  const h = await harness(new DenyGate());
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'scroll', dy: 600 } });
    assert.equal(m.ok, false);
    assert.match(m.error as string, /gate denied/);
  } finally { await h.close(); }
});

// ── fetch — credentialed GET, url-bound (the contacts-CSV-export primitive) ───────────
test('fetch: a url-bound token returns the credentialed body', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'fetch', url: 'https://x.test/export.csv' } });
    assert.equal(m.ok, true);
    const r = await h.rpc({ method: 'Nomik.fetch', params: { url: 'https://x.test/export.csv' }, _gate: m.token as string });
    const res = r.result as { dispatched?: string; status?: number; body?: string } | undefined;
    assert.equal(res?.dispatched, 'fetch');
    assert.equal(res?.status, 200);
    assert.equal(res?.body, 'name,email\nAda,ada@x.test');
  } finally { await h.close(); }
});

test('fetch: a token bound to one url cannot fetch another (url mismatch)', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'fetch', url: 'https://good.test/a' } });
    const r = await h.rpc({ method: 'Nomik.fetch', params: { url: 'https://evil.test/b' }, _gate: m.token as string });
    assert.match(errMsg(r), /url mismatch/);
    assert.equal(h.mock.dispatched.filter((d) => d.method === 'Nomik.fetch').length, 0);
  } finally { await h.close(); }
});

test('fetch: the gate can DENY a fetch (no token; unattended fails closed at the real gate)', async () => {
  const h = await harness(new DenyGate());
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'fetch', url: 'https://x.test/a' } });
    assert.equal(m.ok, false);
    assert.match(m.error as string, /gate denied/);
  } finally { await h.close(); }
});

// ── getDownload — retrieve the file the page downloaded (captured on-device) ──────────
test('getDownload: an approved token returns the captured download bytes', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'getDownload' } });
    assert.equal(m.ok, true);
    const r = await h.rpc({ method: 'Nomik.getDownload', _gate: m.token as string });
    const res = r.result as { dispatched?: string; filename?: string; body?: string } | undefined;
    assert.equal(res?.dispatched, 'getDownload');
    assert.equal(res?.filename, 'export.csv');
    assert.equal(res?.body, 'name\nAda');
  } finally { await h.close(); }
});

test('getDownload: a DENIED gate issues no token', async () => {
  const h = await harness(new DenyGate());
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'getDownload' } });
    assert.equal(m.ok, false);
    assert.match(m.error as string, /gate denied/);
  } finally { await h.close(); }
});

test('getDownload: a click token cannot drive a getDownload (action-mismatch)', async () => {
  const h = await harness();
  try {
    const m = await h.rpc({ __broker: 'mintToken', action: { type: 'click', selector: '#pay' } });
    const r = await h.rpc({ method: 'Nomik.getDownload', _gate: m.token as string });
    assert.match(errMsg(r), /action-mismatch/);
  } finally { await h.close(); }
});

// ── capture (T1.1) — the secret leaves via the SINK, never the agent RPC ─────────────
test('capture: an approved capture sends the secret to the SINK and never returns it on the RPC', async () => {
  const sink = new RecordingSink();
  const h = await harness(new AutoApproveGate(), sink);
  try {
    const r = await h.rpc({ __broker: 'capture', kind: 'openai', authMode: 'api_key', action: { selector: '#api-key' } });
    // The agent learns only that a binding was created — never the secret.
    assert.equal(r.ok, true);
    assert.equal(r.bindingId, 'binding-1');
    assert.equal(r.kind, 'openai');
    // The secret must NOT appear anywhere in the agent-facing reply.
    assert.equal(JSON.stringify(r).includes('sk-secret-key-xyz'), false, 'secret must never be in the RPC reply');
    // The sink — and ONLY the sink — received the secret.
    assert.equal(sink.received.length, 1);
    assert.equal(sink.received[0]?.secret, 'sk-secret-key-xyz');
    assert.equal(sink.received[0]?.kind, 'openai');
    assert.equal(sink.received[0]?.authMode, 'api_key');
    // Gate evidence carries the selector ONLY — never the value.
    assert.equal(sink.received[0]?.evidence.selector, '#api-key');
    assert.equal(JSON.stringify(sink.received[0]?.evidence).includes('sk-secret'), false);
  } finally { await h.close(); }
});

test('capture: a DENIED gate never reads the value and never calls the sink', async () => {
  const sink = new RecordingSink();
  const h = await harness(new DenyGate(), sink);
  try {
    const r = await h.rpc({ __broker: 'capture', kind: 'openai', action: { selector: '#api-key' } });
    assert.equal(r.ok, false);
    assert.match(r.error as string, /gate denied/);
    assert.equal(sink.received.length, 0, 'a denied capture must not reach the sink');
  } finally { await h.close(); }
});

test('capture: fails closed when no sink is configured (dev/test) — secret never read', async () => {
  const h = await harness(new AutoApproveGate()); // no sink
  try {
    const r = await h.rpc({ __broker: 'capture', kind: 'openai', action: { selector: '#api-key' } });
    assert.equal(r.ok, false);
    assert.match(r.error as string, /sink not configured/);
  } finally { await h.close(); }
});

test('capture: requires both a selector and a kind', async () => {
  const sink = new RecordingSink();
  const h = await harness(new AutoApproveGate(), sink);
  try {
    const noSel = await h.rpc({ __broker: 'capture', kind: 'openai', action: {} });
    assert.equal(noSel.ok, false);
    assert.match(noSel.error as string, /selector/);
    const noKind = await h.rpc({ __broker: 'capture', action: { selector: '#api-key' } });
    assert.equal(noKind.ok, false);
    assert.match(noKind.error as string, /kind/);
    assert.equal(sink.received.length, 0);
  } finally { await h.close(); }
});

test('capture: an empty field value is reported, not bound', async () => {
  const sink = new RecordingSink();
  const h = await harness(new AutoApproveGate(), sink);
  try {
    h.mock.fieldValue = '   '; // whitespace-only → treated as no value
    const r = await h.rpc({ __broker: 'capture', kind: 'openai', action: { selector: '#api-key' } });
    assert.equal(r.ok, false);
    assert.match(r.error as string, /no value/);
    assert.equal(sink.received.length, 0, 'an empty capture must not reach the sink');
  } finally { await h.close(); }
});
