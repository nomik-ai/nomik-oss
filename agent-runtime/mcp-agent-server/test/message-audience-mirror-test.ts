#!/usr/bin/env tsx
// next-UX P1 (S5) — the in-sandbox canViewMessage MIRROR. The agent read seams (read_channel /
// read_thread / DM) filter raw subject pages by this, so a prompt-injected read can never surface
// another principal's scoped content — the Slack-AI exfil vector.
//
// DRIFT GUARD: mcp's workspace can't import @nomik/platform, so this asserts the EXACT expected
// booleans that the canonical predicate's matrix (packages/platform/test/can-view-message-test.mjs)
// also asserts — if either implementation drifts, its own matrix test fails. Keep the two in lockstep.
//
// Run: pnpm --filter @nomik/runtime-mcp-agent run test:message-audience-mirror

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canViewMessage } from '../../shared/messageAudience';

const scoped = (visibleTo: string[]) => ({ from: 'agent-oracle', content: 'secret', audience: { mode: 'scoped', visibleTo, reason: 'r' } });

// [viewer, message, expectedVisible] — the canonical matrix, asserted verbatim against the mirror.
const CASES: Array<[string | undefined, unknown, boolean]> = [
  // channel-wide / pre-P1 / system-like ⇒ visible to anyone (incl. anonymous)
  ['anyone', { from: 'y', content: 'hi' }, true],
  [undefined, { from: 'y', content: 'hi' }, true],
  ['x', { from: 'y', audience: { mode: 'channel', visibleTo: [] } }, true],
  // scoped ⇒ only a party (or the author)
  ['agent-oracle', scoped(['agent-oracle', 'p-alice']), true], // recipient
  ['p-alice', scoped(['agent-oracle', 'p-alice']), true], // recipient
  ['agent-oracle', scoped(['p-alice']), true], // author safety-net
  ['agent-bystander', scoped(['agent-oracle', 'p-alice']), false], // THE exfil case
  [undefined, scoped(['p-alice']), false], // no viewer
  // corrupt scoped rows fail CLOSED
  ['x', { from: 'y', audience: { mode: 'scoped' } }, false],
  ['x', { from: 'y', audience: { mode: 'scoped', visibleTo: 'x' } }, false],
  ['x', { from: 'y', audience: { mode: 'scoped', visibleTo: [] } }, false],
];

test('canViewMessage mirror matches the canonical visibility matrix exactly', () => {
  for (const [viewer, msg, expected] of CASES) {
    assert.equal(
      canViewMessage(viewer, msg as never),
      expected,
      `viewer=${String(viewer)} msg=${JSON.stringify(msg)} expected ${expected}`,
    );
  }
});
