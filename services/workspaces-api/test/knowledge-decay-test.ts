#!/usr/bin/env tsx
// S3 (COGNITIVE-PRIMITIVES-AUDIT §4.3) — decay / salience ranking contract.
//
// reScoreWithDecay blends relevance × recency × importance × frequency after RRF fusion. Locks:
//   - the blend weights SUM TO 1 (asserted at load + here)
//   - a stale note ranks BELOW a fresh one of equal relevance (recency)
//   - higher importance / higher access-count wins, all else equal
//   - relevance still DOMINATES (a far-more-relevant stale note beats a fresh irrelevant one)
//   - KNOWLEDGE_DECAY=off ⇒ identity passthrough (input order unchanged)
//
// Pure unit test — no DB. Run: tsx --test test/knowledge-decay-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reScoreWithDecay, DECAY_WEIGHTS } from '../src/modules/knowledge/domain/decay';
import type { KnowledgeHit, KnowledgeItem } from '../src/modules/knowledge/domain/types';

const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;
function hit(id: string, score: number, o: { ageHours?: number; importance?: number; accessCount?: number } = {}): KnowledgeHit {
  const last = new Date(NOW - (o.ageHours ?? 0) * HOUR);
  const item: KnowledgeItem = {
    id, workspaceId: 'ws', type: 'memory', scope: 'agent', agentId: null, title: id, body: id, tags: [],
    status: 'active', createdByPrincipalId: null, createdAt: last, retiredAt: null,
    skillVersion: null, rulesHash: null, trust: 0.4, provenance: 'self_unverified', authorAgentId: null,
    lastAccessedAt: last, accessCount: o.accessCount ?? 0, importance: o.importance ?? 5,
  };
  return { item, score };
}
const order = (hits: KnowledgeHit[]) => hits.map((h) => h.item.id).join(',');

test('decay weights sum to 1', () => {
  const s = DECAY_WEIGHTS.rel + DECAY_WEIGHTS.rec + DECAY_WEIGHTS.imp + DECAY_WEIGHTS.freq;
  assert.ok(Math.abs(s - 1) < 1e-9, `weights must sum to 1 (got ${s})`);
});

test('recency: stale note ranks below a fresh one of EQUAL relevance', () => {
  const out = reScoreWithDecay([
    hit('stale', 0.02, { ageHours: 24 * 90 }), // 90 days untouched
    hit('fresh', 0.02, { ageHours: 1 }),
  ], NOW);
  assert.equal(order(out), 'fresh,stale');
});

test('importance and frequency break ties (all else equal)', () => {
  assert.equal(order(reScoreWithDecay([hit('low', 0.02, { importance: 4 }), hit('high', 0.02, { importance: 10 })], NOW)), 'high,low');
  assert.equal(order(reScoreWithDecay([hit('rare', 0.02, { accessCount: 0 }), hit('hot', 0.02, { accessCount: 50 })], NOW)), 'hot,rare');
});

test('relevance DOMINATES: a far-more-relevant stale note beats a fresh irrelevant one', () => {
  const out = reScoreWithDecay([
    hit('fresh-irrelevant', 0.005, { ageHours: 0 }),
    hit('relevant-stale', 0.033, { ageHours: 24 * 365 }), // a year old but top relevance
  ], NOW);
  assert.equal(out[0].item.id, 'relevant-stale', 'the 0.5 relevance weight keeps a strong match on top');
});

test('KNOWLEDGE_DECAY=off ⇒ identity (input order unchanged)', () => {
  const saved = process.env.KNOWLEDGE_DECAY;
  process.env.KNOWLEDGE_DECAY = '0';
  try {
    const input = [hit('stale', 0.02, { ageHours: 24 * 90 }), hit('fresh', 0.02, { ageHours: 1 })];
    const out = reScoreWithDecay(input, NOW);
    assert.equal(order(out), 'stale,fresh', 'off → no reordering');
    assert.equal(out, input, 'off → returns the same array reference (true passthrough)');
  } finally {
    if (saved === undefined) delete process.env.KNOWLEDGE_DECAY; else process.env.KNOWLEDGE_DECAY = saved;
  }
});

test('single hit / empty → returned as-is (nothing to reorder)', () => {
  const one = [hit('only', 0.02)];
  assert.equal(reScoreWithDecay(one, NOW), one);
  assert.deepEqual(reScoreWithDecay([], NOW), []);
});
