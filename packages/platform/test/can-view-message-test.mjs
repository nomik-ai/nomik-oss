// next-UX P1 scoped messages — the canViewMessage VISIBILITY MATRIX (NDB-3).
//
// This predicate is the ONE rule every read/egress seam applies (S2–S10,
// wiring/03-chat-messaging.md). The matrix locks the security-bearing edges:
//   - absent/channel audience ⇒ visible to everyone (every pre-P1 row — back-compat).
//   - scoped ⇒ ONLY visibleTo members (+ the author safety-net) see it.
//   - a CORRUPT scoped row (missing/empty/garbage visibleTo) fails CLOSED — never leaks.
//   - an anonymous/unresolved viewer sees channel-wide rows only.
//
// Run: pnpm --filter @nomik/platform run test:can-view-message

import { test } from 'node:test';
import assert from 'node:assert';
import { canViewMessage, clampAudience, MessageAudienceSchema } from '../dist/events/messaging.js';

const scoped = (visibleTo, extra = {}) => ({
  from: 'agent-oracle',
  content: 'Your Stripe balance is …',
  audience: { mode: 'scoped', visibleTo, reason: 'personal-connector', ...extra },
});

test('channel-wide + pre-P1 rows: visible to everyone (incl. anonymous)', () => {
  assert.equal(canViewMessage('alice', { from: 'bob', content: 'hi' }), true);
  assert.equal(canViewMessage('alice', { from: 'bob', audience: { mode: 'channel', visibleTo: [], reason: '' } }), true);
  assert.equal(canViewMessage(undefined, { from: 'bob' }), true);
  assert.equal(canViewMessage(null, null), true);
});

test('scoped: only visibleTo members see it', () => {
  const msg = scoped(['alice', 'agent-oracle']);
  assert.equal(canViewMessage('alice', msg), true);
  assert.equal(canViewMessage('agent-oracle', msg), true);
  assert.equal(canViewMessage('bob', msg), false, 'non-recipient must NOT see a scoped message');
  assert.equal(canViewMessage(undefined, msg), false, 'anonymous viewer must NOT see a scoped message');
});

test('author safety-net: a sender omitted from its own visibleTo still sees its message', () => {
  assert.equal(canViewMessage('agent-oracle', scoped(['alice'])), true);
  assert.equal(canViewMessage('mallory', scoped(['alice'])), false);
});

test('corrupt scoped rows fail CLOSED (never leak)', () => {
  assert.equal(canViewMessage('alice', { from: 'x', audience: { mode: 'scoped' } }), false);
  assert.equal(canViewMessage('alice', { from: 'x', audience: { mode: 'scoped', visibleTo: 'alice' } }), false, 'non-array visibleTo');
  assert.equal(canViewMessage('alice', { from: 'x', audience: { mode: 'scoped', visibleTo: [] } }), false);
});

test('the wire schema accepts the canonical shape + provenance and rides passthrough', () => {
  const parsed = MessageAudienceSchema.safeParse({
    mode: 'scoped',
    visibleTo: ['p-alice', 'agent-oracle'],
    reason: 'Oracle read YOUR personal Stripe',
    provenance: { connectorKind: 'stripe', boundPrincipalId: 'p-alice' },
  });
  assert.equal(parsed.success, true);
  const bad = MessageAudienceSchema.safeParse({ mode: 'everyone', visibleTo: [], reason: '' });
  assert.equal(bad.success, false, 'unknown mode must be rejected');
});

// ── clampAudience — the S1 write-seam clamp (narrow-only, never widen) ─────────

test('clamp: non-scoped requests pass through as channel-wide (undefined)', () => {
  assert.equal(clampAudience(undefined, { senderId: 'a', senderIsHuman: false }), undefined);
  assert.equal(clampAudience({ mode: 'channel', visibleTo: [], reason: '' }, { senderId: 'a', senderIsHuman: true }), undefined);
});

test('clamp: a HUMAN sender is self-authorizing — request honored, sender always included', () => {
  const out = clampAudience(
    { mode: 'scoped', visibleTo: ['p-bob'], reason: 'note to bob' },
    { senderId: 'p-alice', senderIsHuman: true },
  );
  assert.deepEqual(out, { mode: 'scoped', visibleTo: ['p-alice', 'p-bob'], reason: 'note to bob' });
});

test('clamp: an AGENT may scope ONLY to itself + its acting principal — strangers dropped', () => {
  const out = clampAudience(
    { mode: 'scoped', visibleTo: ['p-alice', 'p-mallory'], reason: 'stripe result' },
    { senderId: 'agent-oracle', senderIsHuman: false, actingPrincipalId: 'p-alice' },
  );
  assert.deepEqual(out.visibleTo.sort(), ['agent-oracle', 'p-alice'], 'p-mallory must be dropped (narrow-only)');
});

test('clamp: an AUTONOMOUS agent turn cannot scope at all (no operator-invisible channel)', () => {
  const out = clampAudience(
    { mode: 'scoped', visibleTo: ['agent-oracle'], reason: 'hide this' },
    { senderId: 'agent-oracle', senderIsHuman: false },
  );
  assert.equal(out, undefined, 'autonomous scoping must be dropped — channel-wide');
});

test('clamp: requested provenance is DROPPED (server-derived only)', () => {
  const out = clampAudience(
    { mode: 'scoped', visibleTo: ['p-alice'], reason: 'x', provenance: { connectorKind: 'forged' } },
    { senderId: 'agent-oracle', senderIsHuman: false, actingPrincipalId: 'p-alice' },
  );
  assert.equal(out.provenance, undefined, 'a model-supplied provenance must never be stamped');
});
