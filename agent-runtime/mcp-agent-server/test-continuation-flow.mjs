#!/usr/bin/env node
// Connect-card SHAPE gate (fast, in-process, zero deps).
//
// Connection state moved to the FRONTEND: workspace-web derives a card.connect's state (idle →
// connecting → connected/failed) from the workspace connector bindings — the source of truth — in
// connectCardState.ts. The agent no longer seeds an AGENT_WIDGETS doc or flips the card in place; its
// only continuation job is to RESUME the parked task (that DELIVERY contract — a direct, non-self,
// wakeAuthorized inbox publish — is locked in test-continuation-delivery.mjs; keep BOTH gates).
//
// This gate proves the card the agent SUGGESTS is well-formed: an idle, renderer-parseable card.connect
// that is a plain ONE-SHOT (no living-widget id/overlay) — because the FE, not the agent, drives its
// state from here on. If a producer drifts (drops a required field, mis-types `state`), the chat surface
// silently falls back to plain text; this catches that early.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import widgetsModule from './widgets.js';

const { buildSuggestConnectorWidget } = widgetsModule;

// Mirrors how oracleSuggestConnector builds the card today: a plain (non-living) card.connect.
function buildSuggestCard(kind, displayName, reason, workspaceId) {
  return buildSuggestConnectorWidget(
    { kind, displayName, defaultMode: 'oauth', reason, workspaceId },
    { ref: `suggest_connector.test-${kind}` },
  );
}

test('the suggested card is an idle card.connect with the operator-visible reason embedded', () => {
  const w = buildSuggestCard('google_workspace', 'Google Workspace', 'the operator asked for email triage', 'ws-test');
  assert.equal(w.blocks.length, 1);
  const card = w.blocks[0];
  assert.equal(card.type, 'card.connect');
  assert.equal(card.connector, 'google_workspace');
  assert.equal(card.state, 'idle', 'the agent posts the card idle — the FE flips it (connecting/connected) from the bindings');
  assert.match(card.reason, /email triage/);
  assert.ok(card.cta, 'CTA present so the operator can click Connect');
});

test('the suggested card is renderer-parseable (passes BlockKitDocSchema)', async () => {
  const { BlockKitDocSchema } = await import('../../packages/widgets/src/types.ts');
  const parsed = BlockKitDocSchema.safeParse(buildSuggestCard('stripe', 'Stripe', 'reconcile revenue', 'ws-x'));
  assert.equal(parsed.success, true, `suggested card must produce a renderer-parseable BlockKitDoc: ${parsed.error?.message}`);
});

test('back-compat: pre-Phase-7 card.connect (no `state` field) still validates', async () => {
  const { BlockKitDocSchema } = await import('../../packages/widgets/src/types.ts');
  // Legacy in-flight widgets may lack `state`; buildSuggestConnectorWidget stamps state:'idle' now.
  const legacy = {
    schema: 'nomik.widget.v1',
    source: { connector: 'stripe', ref: 'legacy.1' },
    blocks: [
      {
        type: 'card.connect',
        connector: 'stripe',
        displayName: 'Stripe',
        reason: 'legacy reason',
        cta: { action_id: 'start_connect', label: 'Connect Stripe', mode: 'oauth' },
      },
    ],
    actions: { start_connect: { method: 'POST', path: '/v1/connectors/stripe/oauth/start' } },
  };
  const parsed = BlockKitDocSchema.safeParse(legacy);
  assert.equal(parsed.success, true, 'legacy card.connect without state must still parse (back-compat)');
});

test('the suggested connect card is a ONE-SHOT, not a living widget (FE owns its state now)', () => {
  // No opts.id ⇒ no doc.id / live flag ⇒ the card receives NO AGENT_WIDGETS overlay. The FE derives
  // its state from the bindings query instead of the agent flipping it in place.
  const oneShot = buildSuggestCard('stripe', 'Stripe', 'reconcile revenue', 'ws-x');
  assert.equal(oneShot.id, undefined, 'suggested card carries no doc.id ⇒ not a living widget')
  assert.equal(oneShot.live, undefined, 'suggested card is not flagged live ⇒ no in-place overlay path');
});
