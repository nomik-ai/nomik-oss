#!/usr/bin/env tsx
// Unit tests — MENTIONS-PROTOCOL D-MEN-10 read-path adaptor (services/runtime-api/src/domain/messaging/Channel.ts).
//
// The publish path always emits AgentRef[]; historical JetStream rows still carry `mentions` as a
// string[]. `coerceMentions` is the one-way INWARD adaptor every read path runs so downstream
// consumers (UI chip, worker situation header, audit, activity event detail) only ever see
// AgentRef[]. The single atomic-cutover requires this read-only coercion (no overlap on the wire).
//
// Run:
//   pnpm --filter @agentworkspace/runtime-api exec tsx --test test/mention-coerce-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { coerceMentions } from '../src/domain/messaging/Channel';
import type { AgentRef } from '../src/domain/messaging/AgentMessage';

const aliasOf = (id: string): string => {
  if (id === 'agt-oracle') return 'Nomik';
  if (id === 'usr-op') return 'gabriel';
  return id;
};
const isHuman = (id: string): boolean => id.startsWith('usr-');

test('coerces a historical string[] to AgentRef[] with kind based on isHuman()', () => {
  const out = coerceMentions(['agt-oracle', 'usr-op'], aliasOf, isHuman);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { kind: 'agent', id: 'agt-oracle', alias: 'Nomik', source: 'merged' });
  assert.deepEqual(out[1], { kind: 'human', id: 'usr-op', alias: 'gabriel', source: 'merged' });
});

test('passes an already-typed AgentRef[] through with alias/source repaired if missing', () => {
  const raw: any = [{ kind: 'agent', id: 'agt-oracle' }, { kind: 'human', id: 'usr-op', alias: 'gabriel', source: 'body' }];
  const out = coerceMentions(raw, aliasOf, isHuman);
  assert.equal(out.length, 2);
  // First entry missing alias + source → resolved from aliasOf + defaulted to 'merged'
  assert.equal(out[0].alias, 'Nomik');
  assert.equal(out[0].source, 'merged');
  // Second entry kept verbatim (alias + source were present + valid)
  assert.equal(out[1].alias, 'gabriel');
  assert.equal(out[1].source, 'body');
});

test('defaults invalid source field to "merged"', () => {
  const raw: any = [{ kind: 'agent', id: 'agt-oracle', alias: 'Nomik', source: 'bogus' }];
  const out = coerceMentions(raw, aliasOf, isHuman);
  assert.equal(out[0].source, 'merged');
});

test('drops malformed entries (no string id) silently', () => {
  const raw: any = [{ kind: 'agent' }, null, 42, { id: 'agt-oracle', kind: 'agent', alias: 'Nomik', source: 'body' }];
  const out = coerceMentions(raw, aliasOf, isHuman);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'agt-oracle');
});

test('non-array input returns []', () => {
  assert.deepEqual(coerceMentions(undefined, aliasOf, isHuman), []);
  assert.deepEqual(coerceMentions(null, aliasOf, isHuman), []);
  assert.deepEqual(coerceMentions('oracle', aliasOf, isHuman), []);
  assert.deepEqual(coerceMentions({ id: 'x' }, aliasOf, isHuman), []);
});

test('typed entry with kind:"human" preserves kind even if id pattern would suggest agent', () => {
  // The wire's declared kind wins over the isHuman heuristic — preserves declared identity.
  const raw: AgentRef[] = [{ kind: 'human', id: 'agt-mistakenly-prefixed', alias: 'Edge', source: 'merged' }];
  const out = coerceMentions(raw, aliasOf, isHuman);
  assert.equal(out[0].kind, 'human');
});
