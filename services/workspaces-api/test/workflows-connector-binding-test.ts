#!/usr/bin/env tsx
// Focused contract test for WorkflowRunner.runConnectorAction binding resolution.
//
// REGRESSION this pins: the runner used to pick the NEWEST active binding via a raw
// `ORDER BY created_at DESC LIMIT 1` with NO scope filter — the scope-bypass
// findFirstActiveBinding anti-pattern that ConnectionResolver (the single scope
// rule, D-CPB-19) exists to replace. If that newest binding was a member's PERSONAL
// one, dispatch fail-closed with the opaque "binding belongs to a different
// principal"; worse, a usable workspace-shared binding that happened to be OLDER was
// never tried. The fix routes through ConnectionResolver.resolveByKind(ws, kind,
// null) — autonomous ⇒ workspace-shared ONLY, never personal — mirroring
// ConnectorActionBroker. The resolver's own precedence (shared chosen over a newer
// personal) is exhaustively covered by connection-resolver-test.ts; this asserts the
// RUNNER's wiring + the clear, actionable errors, with a fake db (no NATS, no PG).

// encryptSecret (pulled in transitively) reads the vault key at module load.
if (!process.env.PLATFORM_VAULT_KEY) process.env.PLATFORM_VAULT_KEY = Buffer.alloc(32, 0x42).toString('base64');
process.env.NODE_ENV = 'test';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { silentLogger } from '@nomik/platform';
import { WorkflowRunner } from '../src/modules/workflows/infrastructure/WorkflowRunner';

const WS = '00000000-0000-4000-8000-000000000001';

// A fake db whose every query returns the supplied binding rows. runConnectorAction
// throws on an unusable binding BEFORE reaching dispatch, so the only query that runs
// is ConnectionResolver.resolveByKind's SELECT — no SQL-string matching needed.
function makeRunner(rows: Array<Record<string, unknown>>): WorkflowRunner {
  const db = {
    runInWorkspace: async (_o: unknown, fn: () => Promise<unknown>) => fn(),
    query: async () => ({ rows }),
  };
  return new WorkflowRunner(db as never, {} as never, {} as never, silentLogger, {} as never);
}

const STEP = { id: 'act', connector: 'stripe', action: 'create_charge', inputs: {} };
const CTX = { run: { id: 'run-1' } };
const liveSignal = (): AbortSignal => new AbortController().signal;

function binding(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'b1', workspace_id: WS, kind: 'stripe', status: 'active', auth_mode: 'oauth',
    credentials_vault_ref: 'vault:x', bound_principal_id: null, label: null,
    is_default_for_principal: false, ...over,
  };
}

test('runConnectorAction: only a member PERSONAL binding ⇒ clear shared-binding error, never the opaque dispatch error', async () => {
  const runner = makeRunner([binding({ id: 'b-personal', bound_principal_id: 'member-xyz' })]);
  await assert.rejects(
    () => (runner as never as { runConnectorAction: (...a: unknown[]) => Promise<unknown> })
      .runConnectorAction(STEP, CTX, WS, liveSignal()),
    (e: Error) => {
      assert.match(e.message, /personal/, 'names the personal-only situation');
      assert.match(e.message, /workspace-shared|workspace-level/, 'tells the author what to connect');
      assert.doesNotMatch(e.message, /belongs to a different principal/, 'NOT the old opaque dispatch error');
      return true;
    },
  );
});

test('runConnectorAction: no binding of the kind ⇒ clear "connect a workspace-level" error', async () => {
  const runner = makeRunner([]);
  await assert.rejects(
    () => (runner as never as { runConnectorAction: (...a: unknown[]) => Promise<unknown> })
      .runConnectorAction(STEP, CTX, WS, liveSignal()),
    /no active workspace-shared stripe binding|Connect a workspace-level stripe/,
  );
});
