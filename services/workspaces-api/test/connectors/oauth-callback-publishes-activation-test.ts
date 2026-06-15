#!/usr/bin/env tsx
// Regression — ConnectorsController.oauthCallback MUST publish
// `t.<wsId>.connector.activated` after a successful activation, exactly as the
// api_key path (createConnection) and mockBind already do.
//
// THE BUG THIS PINS: the OAuth callback flipped the binding to `active` and
// emitted the audit row, but never called `activationPublisher.publish(...)`.
// OAuth is the ONLY way the `either`-scope kinds (google_workspace / slack /
// github — none can paste-bind) connect, so a live agent session never learned
// the binding went active: its mcp-agent-server connector catalog stayed on the
// boot snapshot, `connector_list` kept reporting the kind unbound, the
// connector_suggest continuation never resumed, and agents-api's
// StuckAgentReviver never retried. Symptom: "I connected my Gmail but Nomik says
// no email connector is connected."
//
// No Postgres, no NATS. The controller is constructed with fake db + repo + a
// RECORDING activationPublisher; the provider token exchange is a globalThis.fetch
// stub (same technique as connectors-test.ts T13). We drive oauthCallback through
// the success path and assert exactly one activation event with the right shape,
// plus a negative control (replay / no-pending row → MUST NOT publish).
//
// Usage: pnpm --filter @agentworkspace/workspaces-api exec tsx test/connectors/oauth-callback-publishes-activation-test.ts

import crypto from 'crypto';

// Secrets/env MUST be set before the modules that read them at call time.
process.env.CONNECTORS_OAUTH_STATE_SECRET = 'test-oauth-state-secret-0123456789abcdef';
process.env.CONNECTORS_CALLBACK_BASE_URL = 'http://localhost:3103';
process.env.PLATFORM_VAULT_KEY = Buffer.alloc(32, 7).toString('base64'); // 32-byte dev key
process.env.STRIPE_OAUTH_CLIENT_ID = process.env.STRIPE_OAUTH_CLIENT_ID || 'test_stripe_client_id';
process.env.STRIPE_OAUTH_CLIENT_SECRET = process.env.STRIPE_OAUTH_CLIENT_SECRET || 'test_stripe_client_secret';

// Loaded inside main() (dynamic import) so the env above is set first — avoids
// top-level await (unsupported under tsx's cjs transform).
let ConnectorsController: any;
let mintOAuthState: (opts: { workspaceId: string; principalId: string; kind: any; bindingScope: any }) => string;

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

// ── globalThis.fetch stub for the Stripe token exchange ─────────────────────
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : (input?.url ?? String(input));
  if (url === 'https://connect.stripe.com/oauth/token') {
    return new Response(JSON.stringify({ access_token: 'rk_test_abc123', refresh_token: 'rt_test_xyz' }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(input, init);
}) as typeof globalThis.fetch;

type RecordedEvent = { workspaceId: string; bindingId: string; kind: string; authMode: string; tierDetected?: string };

function buildController(opts: { pendingRows: any[]; recorded: RecordedEvent[]; activated: any }) {
  const db = {
    // oauthCallback wraps the body in runInWorkspace — just invoke it.
    runInWorkspace: async (_ctx: unknown, fn: () => Promise<void>) => fn(),
    // The inline vault INSERT.
    query: async () => ({ rows: [] }),
  };
  const repo = {
    listForWorkspace: async () => opts.pendingRows,
    revokePriorActive: async () => 0,
    hasDefaultPersonalBindingOfKind: async () => false,
    activate: async () => opts.activated,
  };
  const automationRepo = {};
  const activationPublisher = {
    publish: async (event: RecordedEvent) => { opts.recorded.push(event); },
  };
  return new ConnectorsController(
    db as any,
    repo as any,
    automationRepo as any,
    undefined,            // audit — success path uses this.audit?.emit (no-op)
    activationPublisher as any,
  );
}

// Minimal Express req/res doubles. callbackUrl uses CONNECTORS_CALLBACK_BASE_URL,
// so req.get/protocol are never read — but provide them defensively.
function makeReq(kind: string, code: string, state: string) {
  return {
    params: { kind },
    query: { code, state },
    protocol: 'http',
    get: (_h: string) => 'localhost:3103',
  } as any;
}
function makeRes() {
  const res: any = { statusCode: 0, headers: {} as Record<string, string>, body: undefined };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; };
  res.status = (s: number) => { res.statusCode = s; return res; };
  res.send = (b: unknown) => { res.body = b; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  return res;
}

async function main() {
  ({ ConnectorsController } = await import('../../src/modules/connectors/ConnectorsController'));
  ({ mintOAuthState } = await import('../../src/modules/connectors/oauthState'));

  const WS = crypto.randomUUID();
  const PRINCIPAL = crypto.randomUUID();
  const PENDING_ID = crypto.randomUUID();

  // ── CASE 1 — success path publishes exactly one activation event ──────────
  console.log('\nCASE 1 — oauthCallback success → publishes t.<ws>.connector.activated');
  {
    const recorded: RecordedEvent[] = [];
    const pendingRows = [{ id: PENDING_ID, kind: 'stripe', authMode: 'oauth', status: 'pending', boundPrincipalId: null }];
    const activated = { id: PENDING_ID, kind: 'stripe', authMode: 'oauth', status: 'active' };
    const controller = buildController({ pendingRows, recorded, activated });

    const state = mintOAuthState({ workspaceId: WS, principalId: PRINCIPAL, kind: 'stripe', bindingScope: 'workspace' });
    const res = makeRes();
    await controller.oauthCallback(makeReq('stripe', 'fake-code-123', state), res);

    check('callback returned 200 (connected page)', res.statusCode === 200, `got ${res.statusCode}`);
    check('published EXACTLY one activation event', recorded.length === 1, `got ${recorded.length}`);
    check('event.workspaceId = state workspace', recorded[0]?.workspaceId === WS, recorded[0]?.workspaceId);
    check('event.bindingId = activated binding id', recorded[0]?.bindingId === PENDING_ID, recorded[0]?.bindingId);
    check('event.kind = stripe', recorded[0]?.kind === 'stripe', recorded[0]?.kind);
    check('event.authMode = oauth', recorded[0]?.authMode === 'oauth', recorded[0]?.authMode);
  }

  // ── CASE 2 — negative control: no pending row (replay) → MUST NOT publish ──
  console.log('\nCASE 2 — replay / no pending row → 404, NO activation event');
  {
    const recorded: RecordedEvent[] = [];
    const controller = buildController({ pendingRows: [], recorded, activated: null });

    const state = mintOAuthState({ workspaceId: WS, principalId: PRINCIPAL, kind: 'stripe', bindingScope: 'workspace' });
    const res = makeRes();
    await controller.oauthCallback(makeReq('stripe', 'fake-code-replay', state), res);

    check('callback returned 404 (nothing pending)', res.statusCode === 404, `got ${res.statusCode}`);
    check('published NO activation event', recorded.length === 0, `got ${recorded.length}`);
  }

  globalThis.fetch = realFetch;
  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
