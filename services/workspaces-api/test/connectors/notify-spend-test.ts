// Locks the money.spent spend-alert pipeline end to end (minus the live NATS hop,
// which can't run here): the envelope passes the notifications trust boundary,
// the classifier PERSISTS it (reaches the inbox — the whole point), and the
// renderer produces an operator-readable line. If a future edit set
// needs_judgment=false (the classifier's drop rule) the persist test would catch
// that the alert silently stopped reaching anyone.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeParseEnvelope } from '@nomik/platform/events';
import { buildMoneySpentEnvelope, buildReservationStaleEnvelope } from '../../src/modules/connectors/notifySpend';
import { render } from '../../src/modules/notifications/domain/render';
import { classify } from '../../src/modules/notifications/domain/classifier';

const WS = '00000000-0000-0000-0000-0000000000aa';
const SPEND = { requesterId: 'agent-1', amount: 80, currency: 'EUR', payee: 'URSSAF', connectorKind: 'qonto', grantId: 'g1' };
const AT = '2026-06-03T14:02:00.000Z';

test('money.spent envelope passes the notifications trust boundary (safeParseEnvelope)', () => {
  const parsed = safeParseEnvelope(buildMoneySpentEnvelope(WS, SPEND, AT));
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  if (parsed.success) {
    assert.equal(parsed.envelope.type, 'money.spent');
    assert.equal(parsed.envelope.class, 'threshold');
    assert.equal(parsed.envelope.needs_judgment, true);
    assert.equal(parsed.envelope.workspaceId, WS);
    assert.deepEqual(parsed.envelope.actor, { type: 'agent', id: 'agent-1' });
  }
});

test('classifier PERSISTS money.spent (it reaches the inbox, not dropped)', () => {
  const parsed = safeParseEnvelope(buildMoneySpentEnvelope(WS, SPEND, AT));
  assert.ok(parsed.success);
  if (parsed.success) {
    const decision = classify(parsed.envelope);
    assert.equal(decision.persist, true, decision.reason);
  }
});

test('render(money.spent) → operator-readable title + actionable body', () => {
  const parsed = safeParseEnvelope(buildMoneySpentEnvelope(WS, SPEND, AT));
  assert.ok(parsed.success);
  if (parsed.success) {
    const { title, body } = render(parsed.envelope, parsed.payload);
    assert.match(title, /paid EUR 80\.00 to URSSAF via qonto/);
    assert.ok(body && /mandate/i.test(body));
  }
});

test('render degrades gracefully without payee/currency', () => {
  const parsed = safeParseEnvelope(buildMoneySpentEnvelope(WS, { requesterId: 'a', amount: 50, connectorKind: 'stripe', grantId: 'g2' }, AT));
  assert.ok(parsed.success);
  if (parsed.success) {
    const { title } = render(parsed.envelope, parsed.payload);
    assert.match(title, /paid 50\.00 via stripe/);
  }
});

// ── money.reservation_stale (crash-leak flag) — same pipeline, distinct render ──
const STALE = { requesterId: 'agent-1', amount: 60, currency: 'EUR', payee: 'Free Pro', connectorKind: 'qonto', grantId: 'g1', dispatchId: 'd2', reservedAt: AT };

test('reservation_stale envelope passes the trust boundary + classifier PERSISTS it (high priority)', () => {
  const parsed = safeParseEnvelope(buildReservationStaleEnvelope(WS, STALE, AT));
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  if (parsed.success) {
    assert.equal(parsed.envelope.type, 'money.reservation_stale');
    assert.equal(parsed.envelope.needs_judgment, true);
    assert.equal(parsed.envelope.priority, 'high');
    assert.equal(classify(parsed.envelope).persist, true);
  }
});

test('render(reservation_stale) → operator-actionable "verify at the provider" line', () => {
  const parsed = safeParseEnvelope(buildReservationStaleEnvelope(WS, STALE, AT));
  assert.ok(parsed.success);
  if (parsed.success) {
    const { title, body } = render(parsed.envelope, parsed.payload);
    assert.match(title, /Unconfirmed payment — EUR 60\.00 to Free Pro via qonto/);
    assert.ok(body && /verify/i.test(body) && /provider/i.test(body));
  }
});
