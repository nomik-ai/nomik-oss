import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TokenStore } from '../src/tokens.js';
import type { ActionEvidence } from '../src/types.js';

const evidence: ActionEvidence = { selector: '#pay', backendNodeId: 42, html: '<button>Pay</button>', coords: { x: 20, y: 20 } };
const mint = (store: TokenStore) => store.mint({ actionKind: 'click', selector: '#pay', backendNodeId: 42, evidence });

test('a freshly minted token is gettable, unused, and node-bound', () => {
  const store = new TokenStore();
  const token = mint(store);
  const rec = store.get(token);
  assert.ok(rec);
  assert.equal(rec.used, false);
  assert.equal(rec.backendNodeId, 42);
  assert.equal(rec.selector, '#pay');
});

test('consume() marks the token used (single-use)', () => {
  const store = new TokenStore();
  const token = mint(store);
  store.consume(token);
  assert.equal(store.get(token)?.used, true);
});

test('an unknown token returns undefined', () => {
  const store = new TokenStore();
  assert.equal(store.get('not-a-real-token'), undefined);
});

test('TTL expiry is in the past once elapsed', () => {
  const store = new TokenStore({ ttlMs: -1 }); // already expired
  const token = mint(store);
  const rec = store.get(token);
  assert.ok(rec);
  assert.ok(Date.now() > rec.expiresAt, 'token should be expired');
});
