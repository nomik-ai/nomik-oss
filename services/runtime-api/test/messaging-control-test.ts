#!/usr/bin/env tsx
// test:messaging-control — guards the D-SOP-6 "a wake must never throw into the caller" invariant
// (docs/specs/AGENT-RUNTIME/SELF-ORCHESTRATION-PROTOCOL.md §14).
//
// REGRESSION for the 2026-05-27 incident: wakeViaControl resolved the workspace via wsIdFor(agentId),
// which THROWS for an agent not in AGENT_WORKSPACE_RESOLVER (a dormant agent — the exact case we wake).
// The unguarded throw propagated out of ConversationService.sendMessage and 500'd the operator's DM.
// A wake is best-effort: it must resolve the workspace (explicit → resolver → request-ALS) WITHOUT
// throwing, and skip silently if none resolves. This test fails if anyone reverts that guard.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessagingControl } from '../src/infrastructure/messaging/MessagingControl';

const flush = () => new Promise((r) => setImmediate(r));

function harness(opts: { wsIdForThrows?: boolean; alsWs?: string | null } = {}) {
  const published: Array<{ subject: string }> = [];
  const pool: any = {
    get: async () => ({
      connection: () => ({ publish: (subject: string) => published.push({ subject }) }),
      sc: { encode: (s: string) => s },
    }),
  };
  const standbyAt = new Set<string>(['agent-1']);
  const deps = {
    wsIdFor: (_id: string) => {
      if (opts.wsIdForThrows) throw new Error('workspaceId required for agent — not registered with AGENT_WORKSPACE_RESOLVER');
      return 'ws-resolver';
    },
    wsId: () => {
      if (opts.alsWs === null) throw new Error('no request ALS');
      return opts.alsWs ?? 'ws-als';
    },
  };
  const roster = { clearStandby: (_wsId: string, id: string) => standbyAt.delete(id) };
  return { mc: new MessagingControl(pool, roster as any, deps), published, standbyAt };
}

test('wakeViaControl: never throws when wsIdFor throws — falls back to the request-ALS workspace (the incident)', async () => {
  const { mc, published, standbyAt } = harness({ wsIdForThrows: true, alsWs: 'ws-als' });
  assert.doesNotThrow(() => mc.wakeViaControl('agent-1', 'operator')); // pre-fix: this threw → 500 on the DM
  await flush();
  assert.ok(!standbyAt.has('agent-1'), 'cleared standby via the ALS-workspace fallback');
  assert.ok(published.some((p) => p.subject.includes('ws-als')), 'published the wake control on the ALS workspace');
});

test('wakeViaControl: an explicit wsId is used directly (no resolver lookup, no throw even if resolver would)', async () => {
  const { mc, published, standbyAt } = harness({ wsIdForThrows: true });
  assert.doesNotThrow(() => mc.wakeViaControl('agent-1', 'operator', 'ws-explicit'));
  await flush();
  assert.ok(!standbyAt.has('agent-1'));
  assert.ok(published.some((p) => p.subject.includes('ws-explicit')), 'published on the explicit workspace');
});

test('wakeViaControl: no workspace resolvable → skips gracefully (no throw, no wake, standby untouched)', async () => {
  const { mc, published, standbyAt } = harness({ wsIdForThrows: true, alsWs: null });
  assert.doesNotThrow(() => mc.wakeViaControl('agent-1', 'operator'));
  await flush();
  assert.ok(standbyAt.has('agent-1'), 'standby NOT cleared when no workspace could be resolved');
  assert.equal(published.length, 0, 'no control published when the workspace is unknown');
});

// §7.3 of INCIDENT-2026-05-29-CROSS-WORKSPACE-AGENT-LEAK.md — a caller in workspace A must
// not wake an agent that lives in workspace B. The agent's authoritative ws (wsIdFor='ws-resolver')
// differs from the caller's request ALS ws ('ws-A'), so the wake is refused (no-op, never throws).
test('wakeViaControl: cross-workspace wake is refused (caller ws ≠ agent ws) — no publish, standby untouched', async () => {
  const { mc, published, standbyAt } = harness({ alsWs: 'ws-A' }); // wsIdFor → 'ws-resolver'
  assert.doesNotThrow(() => mc.wakeViaControl('agent-1', 'operator'));
  await flush();
  assert.ok(standbyAt.has('agent-1'), 'standby NOT cleared for a cross-workspace agent');
  assert.equal(published.length, 0, 'no control published across the tenant boundary');
});
