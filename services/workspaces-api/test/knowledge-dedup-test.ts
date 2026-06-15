#!/usr/bin/env tsx
// S2 (COGNITIVE-PRIMITIVES-AUDIT §4.3) — write-time dedup ladder routing.
//
// Locks WriteKnowledgeUseCase.execute's band decision over the nearest same-bucket active row:
//   sim ≥ 0.97 → NOOP      (return existing, no write)
//   0.92–0.97  → SUPERSEDE (replace + audit)
//   < 0.92     → ADD       (insert; the 0.82–0.92 MIDDLE band collapses to ADD)
// plus: no embedding → ADD, and KNOWLEDGE_DEDUP=0 → ADD without even probing.
//
// Pure unit test — the repo/embeddings/vault are stubs; no DB. Run: tsx --test test/knowledge-dedup-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WriteKnowledgeUseCase } from '../src/modules/knowledge/application/WriteKnowledgeUseCase';

function makeUseCase(opts: { dupScore?: number | null; embed?: number[] | null }) {
  const calls = { findNearDuplicate: 0, insert: 0, supersede: 0 };
  const existing = { id: 'existing-row' } as any;
  const repo = {
    async findNearDuplicate() {
      calls.findNearDuplicate++;
      return opts.dupScore == null ? null : { item: existing, score: opts.dupScore };
    },
    async insert(a: any) { calls.insert++; return { id: 'added', ...a } as any; },
    async supersede(_ws: string, _id: string, a: any) { calls.supersede++; return { id: 'superseded-new', ...a } as any; },
  } as any;
  const embeddings = { async embedItem() { return opts.embed === undefined ? [0.1, 0.2, 0.3] : opts.embed; } } as any;
  const vault = { async getSecret() { return null; } } as any;
  return { uc: new WriteKnowledgeUseCase(repo, embeddings, vault), calls, existing };
}
const INPUT = { type: 'learning' as const, body: 'reconcile invoices before reporting totals', scope: 'agent' as const, agentId: 'a1' };

test('NOOP: sim ≥ 0.97 → returns existing, no insert/supersede', async () => {
  const { uc, calls, existing } = makeUseCase({ dupScore: 0.98 });
  const out = await uc.execute('ws', null, INPUT);
  assert.equal(out, existing, 'returns the existing row');
  assert.deepEqual([calls.insert, calls.supersede], [0, 0], 'no write');
});

test('SUPERSEDE: 0.92 ≤ sim < 0.97 → supersede, not insert', async () => {
  const { uc, calls } = makeUseCase({ dupScore: 0.94 });
  const out = await uc.execute('ws', null, INPUT);
  assert.equal((out as any).id, 'superseded-new', 'returns the new (replacing) row');
  assert.deepEqual([calls.insert, calls.supersede], [0, 1], 'superseded once, no plain insert');
});

test('ADD (MIDDLE band): 0.82 ≤ sim < 0.92 → plain insert', async () => {
  const { uc, calls } = makeUseCase({ dupScore: 0.88 });
  const out = await uc.execute('ws', null, INPUT);
  assert.equal((out as any).id, 'added');
  assert.deepEqual([calls.insert, calls.supersede], [1, 0], 'inserted, not superseded');
});

test('ADD: low similarity → insert', async () => {
  const { uc, calls } = makeUseCase({ dupScore: 0.40 });
  await uc.execute('ws', null, INPUT);
  assert.deepEqual([calls.insert, calls.supersede], [1, 0]);
});

test('ADD: no near-dup at all → insert', async () => {
  const { uc, calls } = makeUseCase({ dupScore: null });
  await uc.execute('ws', null, INPUT);
  assert.deepEqual([calls.findNearDuplicate, calls.insert, calls.supersede], [1, 1, 0]);
});

test('ADD: no embedding → insert WITHOUT probing for a dup', async () => {
  const { uc, calls } = makeUseCase({ dupScore: 0.99, embed: null });
  await uc.execute('ws', null, INPUT);
  assert.deepEqual([calls.findNearDuplicate, calls.insert], [0, 1], 'never probed (no embedding)');
});

test('KNOWLEDGE_DEDUP=0 disables the ladder → always insert', async () => {
  const saved = process.env.KNOWLEDGE_DEDUP;
  process.env.KNOWLEDGE_DEDUP = '0';
  try {
    const { uc, calls } = makeUseCase({ dupScore: 0.99 });
    await uc.execute('ws', null, INPUT);
    assert.deepEqual([calls.findNearDuplicate, calls.insert, calls.supersede], [0, 1, 0], 'disabled → no probe, plain insert');
  } finally {
    if (saved === undefined) delete process.env.KNOWLEDGE_DEDUP; else process.env.KNOWLEDGE_DEDUP = saved;
  }
});
