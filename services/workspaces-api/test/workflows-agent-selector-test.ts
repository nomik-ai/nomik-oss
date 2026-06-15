#!/usr/bin/env tsx
// Focused contract test for WorkflowRunner.resolveAgentSelector.
//
// Pins the agent_task selector behavior, including the new `any` selector. The
// reported bug: an author wrote {role:"any"} expecting "any available agent", but
// resolution does exact-match SQL (role = 'any') and matched nothing. The fix adds
// an EXPLICIT, mutually-exclusive `any:true` (not a magic role sentinel — the schema
// rejects role:"any"+others; see workflows-spec-schema-test.ts). At runtime `any`
// relaxes the empty-selector guard and adds NO narrowing predicate ⇒ the roster
// query matches all active agents (online-first).
//
// The roster query itself needs SUPERUSER_DATABASE_URL (agent.agents is a sibling
// schema), so the full all-active resolution is exercised by the gated runner
// integration test. Here, with the superuser path deliberately unavailable, we
// assert the SELECTOR CONTRACT with a fake db (no NATS, no PG): id passes through,
// an empty selector is rejected, and `any:true` is ACCEPTED (it gets past the
// empty-guard into roster resolution rather than being rejected as empty).

if (!process.env.PLATFORM_VAULT_KEY) process.env.PLATFORM_VAULT_KEY = Buffer.alloc(32, 0x42).toString('base64');
process.env.NODE_ENV = 'test';
// Make the agent.agents roster path deterministically unavailable so a selector
// that PASSES the empty-guard surfaces the SUPERUSER signal (proving it was
// accepted), rather than depending on a live superuser connection.
delete process.env.SUPERUSER_DATABASE_URL;

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { silentLogger } from '@nomik/platform';
import { WorkflowRunner } from '../src/modules/workflows/infrastructure/WorkflowRunner';

const WS = '00000000-0000-4000-8000-000000000001';

function runner(): WorkflowRunner {
  const db = { runInWorkspace: async (_o: unknown, fn: () => Promise<unknown>) => fn(), query: async () => ({ rows: [] }) };
  return new WorkflowRunner(db as never, {} as never, {} as never, silentLogger, {} as never);
}

type Resolve = (ws: string, sel: Record<string, unknown>, bus: unknown) => Promise<string>;
const resolve = (sel: Record<string, unknown>): Promise<string> =>
  (runner() as never as { resolveAgentSelector: Resolve }).resolveAgentSelector(WS, sel, {});

test('resolveAgentSelector: explicit id passes through (no roster lookup)', async () => {
  assert.equal(await resolve({ id: 'agent-123' }), 'agent-123');
});

test('resolveAgentSelector: empty selector is rejected as empty', async () => {
  await assert.rejects(() => resolve({}), /selector empty/);
});

test('resolveAgentSelector: any:true is ACCEPTED — passes the empty-guard into roster resolution', async () => {
  // Reaches the roster query (then surfaces the SUPERUSER requirement, since that
  // path is unavailable here) — crucially NOT rejected as "selector empty".
  await assert.rejects(
    () => resolve({ any: true }),
    (e: Error) => {
      assert.doesNotMatch(e.message, /selector empty/, 'any:true must NOT be treated as an empty selector');
      assert.match(e.message, /SUPERUSER|roster|resolution/i, 'proceeds to roster resolution');
      return true;
    },
  );
});
