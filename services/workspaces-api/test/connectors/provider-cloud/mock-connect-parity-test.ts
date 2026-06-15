#!/usr/bin/env tsx
// 🟣 MOCK-CONNECT-PARITY gate (docs/specs/MOCK-CONNECT-PARITY.md §5).
//
// Proves the user-facing connect path terminates in the simulator with the REAL
// rails untouched: oauthStart (mock branch) → mock-authorize (signed-state
// verify, ~ws~-marked code) → the REAL oauthCallback whose exchangeCode fetch is
// intercepted by the registry-derived token stub (oauth.ts) → vault write whose
// decrypted credential carries the workspace tenancy marker → activation event.
//
// Also pins: D1 (mock wins over real env creds) · replay protection (a valid
// state must not work twice) · google id_token → tier_detected · refresh-grant
// tenancy (spec §1.5 regression) · the signed webhook builder round-trip · and
// the flag-off behavior (every mock surface inert/404).
//
// No Postgres, no NATS, no HTTP server — fake db/repo/publisher (same technique
// as oauth-callback-publishes-activation-test.ts); the ONLY wire is the real
// global fetch, caught by the real interceptor.
//
// Usage: pnpm --filter @agentworkspace/workspaces-api run test:mock-connect-parity

import crypto from 'crypto';

// Env BEFORE the dynamic imports (modules read these at call time, but appConfig
// reads CONNECTORS_CALLBACK_BASE_URL at load).
process.env.MOCK_PROVIDER_CLOUD = '1';
process.env.CONNECTORS_OAUTH_STATE_SECRET = 'test-oauth-state-secret-0123456789abcdef';
process.env.CONNECTORS_CALLBACK_BASE_URL = 'http://localhost:3103';
process.env.PLATFORM_VAULT_KEY = Buffer.alloc(32, 7).toString('base64');
// D1 mock-wins — REAL-looking Stripe creds are deliberately SET: the mock branch
// must still win while MOCK_PROVIDER_CLOUD is on.
process.env.STRIPE_OAUTH_CLIENT_ID = 'real-looking-client-id';
process.env.STRIPE_OAUTH_CLIENT_SECRET = 'real-looking-client-secret';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

type Recorded = { workspaceId: string; bindingId: string; kind: string; authMode: string; tierDetected?: string };
type Activation = { id: string; keyName: string; extras: any };
type Query = { sql: string; params: unknown[] };

interface Ctx {
  pendingRows: any[];
  published: Recorded[];
  activations: Activation[];
  queries: Query[];
}

function makeRes() {
  const res: any = { statusCode: 0, headers: {} as Record<string, string>, body: undefined, redirectedTo: undefined };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; };
  res.status = (s: number) => { res.statusCode = s; return res; };
  res.send = (b: unknown) => { res.body = b; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.redirect = (s: number, url: string) => { res.statusCode = s; res.redirectedTo = url; return res; };
  return res;
}

const HOST = { protocol: 'http', get: (_h: string) => 'localhost:3103' };

async function main() {
  const { installProviderCloud, isMockConnectable, isMockOAuthConnectable } =
    await import('../../../src/modules/connectors/provider-cloud/install');
  const { ConnectorsController } = await import('../../../src/modules/connectors/ConnectorsController');
  const { mintOAuthState } = await import('../../../src/modules/connectors/oauthState');
  const { connectorVaultAad } = await import('../../../src/modules/connectors/vaultAad');
  const { decryptSecret } = await import('@nomik/platform');
  const { mockToken } = await import('../../../src/modules/connectors/provider-cloud/state');
  const { buildStripeWebhook } = await import('../../../src/modules/connectors/provider-cloud/webhooks');
  const { verifyStripeSignature } = await import('../../../src/modules/connectors/adapters/stripe/webhook');

  // The real interceptor + simulators + registry-derived token stubs.
  installProviderCloud();

  const WS = crypto.randomUUID();
  const PRINCIPAL = crypto.randomUUID();

  function buildController(ctx: Ctx) {
    const db = {
      runInWorkspace: async (_c: unknown, fn: () => Promise<void>) => fn(),
      query: async (sql: string, params: unknown[]) => { ctx.queries.push({ sql, params }); return { rows: [] }; },
    };
    const repo = {
      insert: async (row: any) => {
        const r = { id: crypto.randomUUID(), ...row };
        ctx.pendingRows.push({ id: r.id, kind: row.kind, authMode: row.authMode, status: row.status, boundPrincipalId: row.boundPrincipalId ?? null });
        return r;
      },
      listForWorkspace: async () => ctx.pendingRows,
      revokePriorActive: async () => 0,
      hasDefaultPersonalBindingOfKind: async () => false,
      activate: async (id: string, keyName: string, extras: any) => {
        ctx.activations.push({ id, keyName, extras });
        const row = ctx.pendingRows.find((r) => r.id === id);
        if (row) row.status = 'active'; // consumed — a replayed state finds no pending row
        return { id, kind: row?.kind, authMode: 'oauth', status: 'active' };
      },
    };
    const publisher = { publish: async (e: Recorded) => { ctx.published.push(e); } };
    return new ConnectorsController(db as any, repo as any, {} as any, undefined, publisher as any);
  }

  const vaultInsert = (ctx: Ctx) => ctx.queries.find((q) => q.sql.includes('INSERT INTO workspace.vault_secrets'));

  // ── CASE 0 — connectability helpers ─────────────────────────────────────────
  console.log('\nCASE 0 — isMockConnectable / isMockOAuthConnectable');
  {
    for (const k of ['stripe', 'quickbooks', 'google_workspace'] as const) {
      check(`${k} is mock-OAuth-connectable`, isMockOAuthConnectable(k));
    }
    check('whatsapp paste-connectable but NOT oauth (Embedded Signup excluded)',
      isMockConnectable('whatsapp' as any) && !isMockOAuthConnectable('whatsapp' as any));
    check('anthropic (LLM) NOT mock-connectable — real engine keys flow untouched',
      !isMockConnectable('anthropic' as any));
  }

  // ── CASE 1 — stripe: start → mock-authorize → callback, full real rails ────
  console.log('\nCASE 1 — stripe full rail (D1: real env creds set, mock still wins)');
  {
    const ctx: Ctx = { pendingRows: [], published: [], activations: [], queries: [] };
    const controller = buildController(ctx);

    // oauthStart — SPA JSON contract (accepts json, not html).
    const startRes = makeRes();
    await controller.oauthStart({
      ...HOST, params: { kind: 'stripe' }, body: {}, path: '/t',
      principal: { id: PRINCIPAL, type: 'human' }, ctx: { workspaceId: WS },
      accepts: (t: string) => t === 'json',
    } as any, startRes);
    const data = (startRes.body as any)?.data ?? startRes.body;
    check('oauthStart 200 + bindingId', !!data?.bindingId, JSON.stringify(startRes.body).slice(0, 300));
    check('redirectUrl → OUR mock-authorize (not connect.stripe.com — D1)',
      typeof data?.redirectUrl === 'string'
      && data.redirectUrl.includes('/v1/connectors/stripe/oauth/mock-authorize')
      && !data.redirectUrl.includes('connect.stripe.com'),
      data?.redirectUrl);

    // mock-authorize — the simulated consent page 302s to the real callback.
    const state = new URL(data.redirectUrl).searchParams.get('state')!;
    const authRes = makeRes();
    await controller.oauthMockAuthorize({ ...HOST, params: { kind: 'stripe' }, query: { state }, path: '/t' } as any, authRes);
    check('mock-authorize 302', authRes.statusCode === 302, authRes.statusCode);
    const cb = new URL(authRes.redirectedTo);
    check('…to the canonical callback', cb.pathname === '/v1/connectors/stripe/oauth/callback', cb.pathname);
    const code = cb.searchParams.get('code')!;
    check('code is ~ws~-marked', code === `mock~ws~${WS}~stripe`, code);

    // oauthCallback — REAL exchangeCode (global fetch → interceptor → token stub).
    const cbRes = makeRes();
    await controller.oauthCallback({ ...HOST, params: { kind: 'stripe' }, query: { code, state: cb.searchParams.get('state')! }, path: '/t' } as any, cbRes);
    check('callback 200 (connected page)', cbRes.statusCode === 200, `got ${cbRes.statusCode}: ${String(cbRes.body).slice(0, 200)}`);
    check('exactly one activation event', ctx.published.length === 1, ctx.published.length);
    check('event scoped to the state workspace', ctx.published[0]?.workspaceId === WS);

    const vi = vaultInsert(ctx);
    check('vault INSERT happened', !!vi);
    if (vi) {
      const [vws, , ciphertext, , bindingId] = vi.params as [string, string, string, string, string];
      const blob = JSON.parse(decryptSecret(ciphertext, connectorVaultAad({ workspaceId: vws, bindingId, boundPrincipalId: null })));
      check('vaulted access_token is the ws-marked mock credential',
        blob.access_token === mockToken('sk_test_mock', WS, 'stripe'), blob.access_token);
      check('vaulted refresh_token is ws-marked (rotation keeps tenancy)',
        typeof blob.refresh_token === 'string' && blob.refresh_token.includes(`~ws~${WS}~stripe`), blob.refresh_token);
      check('expiry_date stamped from expires_in (refresh path armed)', typeof blob.expiry_date === 'number');
    }

    // Replay — the SAME valid state must not work twice (binding no longer pending).
    const replayRes = makeRes();
    await controller.oauthCallback({ ...HOST, params: { kind: 'stripe' }, query: { code, state: cb.searchParams.get('state')! }, path: '/t' } as any, replayRes);
    check('replay → 404, no second activation', replayRes.statusCode === 404 && ctx.published.length === 1,
      `status ${replayRes.statusCode}, published ${ctx.published.length}`);
  }

  // ── CASE 2 — google_workspace: id_token → tier_detected ────────────────────
  console.log('\nCASE 2 — google_workspace grant carries id_token → tier_detected');
  {
    const ctx: Ctx = { pendingRows: [], published: [], activations: [], queries: [] };
    const controller = buildController(ctx);
    const PENDING = crypto.randomUUID();
    ctx.pendingRows.push({ id: PENDING, kind: 'google_workspace', authMode: 'oauth', status: 'pending', boundPrincipalId: null });
    const state = mintOAuthState({ workspaceId: WS, principalId: PRINCIPAL, kind: 'google_workspace' as any, bindingScope: 'workspace' });

    const authRes = makeRes();
    await controller.oauthMockAuthorize({ ...HOST, params: { kind: 'google_workspace' }, query: { state }, path: '/t' } as any, authRes);
    check('mock-authorize 302', authRes.statusCode === 302, `${authRes.statusCode} ${String(authRes.body).slice(0, 200)}`);
    const cb = new URL(authRes.redirectedTo);

    const cbRes = makeRes();
    await controller.oauthCallback({ ...HOST, params: { kind: 'google_workspace' }, query: { code: cb.searchParams.get('code')!, state: cb.searchParams.get('state')! }, path: '/t' } as any, cbRes);
    check('callback 200', cbRes.statusCode === 200, `got ${cbRes.statusCode}: ${String(cbRes.body).slice(0, 200)}`);
    check('tier_detected = Workspace: northwind.com (id_token hd claim)',
      ctx.activations[0]?.extras?.tierDetected === 'Workspace: northwind.com', ctx.activations[0]?.extras?.tierDetected);
    check('activation event published', ctx.published.length === 1);
  }

  // ── CASE 2b — quickbooks: realmId callback-param capture (spec §7.1) ────────
  console.log('\nCASE 2b — quickbooks realmId rides the callback query param');
  {
    // Mock rails: mock-authorize emits realmId exactly like real Intuit does.
    const ctx: Ctx = { pendingRows: [], published: [], activations: [], queries: [] };
    const controller = buildController(ctx);
    const PENDING = crypto.randomUUID();
    ctx.pendingRows.push({ id: PENDING, kind: 'quickbooks', authMode: 'oauth', status: 'pending', boundPrincipalId: null });
    const state = mintOAuthState({ workspaceId: WS, principalId: PRINCIPAL, kind: 'quickbooks' as any, bindingScope: 'workspace' });

    const authRes = makeRes();
    await controller.oauthMockAuthorize({ ...HOST, params: { kind: 'quickbooks' }, query: { state }, path: '/t' } as any, authRes);
    const cb = new URL(authRes.redirectedTo);
    check('mock-authorize appends realmId', cb.searchParams.get('realmId') === 'mock-realm-9130', authRes.redirectedTo);

    const cbRes = makeRes();
    await controller.oauthCallback({
      ...HOST, params: { kind: 'quickbooks' }, path: '/t',
      query: { code: cb.searchParams.get('code')!, state: cb.searchParams.get('state')!, realmId: cb.searchParams.get('realmId')! },
    } as any, cbRes);
    check('callback 200', cbRes.statusCode === 200, `got ${cbRes.statusCode}: ${String(cbRes.body).slice(0, 200)}`);
    const vi = vaultInsert(ctx);
    if (vi) {
      const [vws, , ciphertext, , bindingId] = vi.params as [string, string, string, string, string];
      const blob = JSON.parse(decryptSecret(ciphertext, connectorVaultAad({ workspaceId: vws, bindingId, boundPrincipalId: null })));
      check('vaulted realm_id present (mock rails)', blob.realm_id === 'mock-realm-9130', blob.realm_id);
      check('vaulted access_token ws-marked', String(blob.access_token).includes(`~ws~${WS}~quickbooks`), blob.access_token);
    } else check('vault INSERT happened', false);

    // REAL-path isolation: token response WITHOUT realm_id + a real-Intuit-style
    // realmId query param — the capture (not the token stub) must supply it.
    const realFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : (input?.url ?? String(input));
      if (url.includes('oauth.platform.intuit.com')) {
        return new Response(JSON.stringify({ access_token: 'qb_real_at', refresh_token: 'qb_real_rt' }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return realFetch(input, init);
    }) as typeof globalThis.fetch;
    try {
      const ctx2: Ctx = { pendingRows: [], published: [], activations: [], queries: [] };
      const controller2 = buildController(ctx2);
      const PENDING2 = crypto.randomUUID();
      ctx2.pendingRows.push({ id: PENDING2, kind: 'quickbooks', authMode: 'oauth', status: 'pending', boundPrincipalId: null });
      const state2 = mintOAuthState({ workspaceId: WS, principalId: PRINCIPAL, kind: 'quickbooks' as any, bindingScope: 'workspace' });
      const cbRes2 = makeRes();
      await controller2.oauthCallback({
        ...HOST, params: { kind: 'quickbooks' }, path: '/t',
        query: { code: 'real-intuit-code', state: state2, realmId: 'real-realm-42' },
      } as any, cbRes2);
      check('real-path callback 200', cbRes2.statusCode === 200, `got ${cbRes2.statusCode}`);
      const vi2 = vaultInsert(ctx2);
      if (vi2) {
        const [vws2, , ct2, , bid2] = vi2.params as [string, string, string, string, string];
        const blob2 = JSON.parse(decryptSecret(ct2, connectorVaultAad({ workspaceId: vws2, bindingId: bid2, boundPrincipalId: null })));
        check('realm_id captured from the CALLBACK QUERY (token body had none)', blob2.realm_id === 'real-realm-42', blob2.realm_id);
      } else check('real-path vault INSERT happened', false);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // ── CASE 3 — refresh grant keeps tenancy (spec §1.5 regression) ─────────────
  console.log('\nCASE 3 — refresh_token grant tenancy');
  {
    const form = (body: Record<string, string>) => ({
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString(),
    });
    const marked = await fetch('https://oauth2.googleapis.com/token',
      form({ grant_type: 'refresh_token', refresh_token: mockToken('refresh', WS, 'google_workspace'), client_id: 'x', client_secret: 'y' }));
    const mj: any = await marked.json();
    check('marked refresh → 200 with ws-marked rotated access_token',
      marked.status === 200 && String(mj.access_token).includes(`~ws~${WS}~google_workspace`), JSON.stringify(mj).slice(0, 200));
    check('rotated refresh_token also ws-marked', String(mj.refresh_token).includes(`~ws~${WS}~`), mj.refresh_token);

    const unmarked = await fetch('https://oauth2.googleapis.com/token',
      form({ grant_type: 'refresh_token', refresh_token: 'tenancy-less-token', client_id: 'x', client_secret: 'y' }));
    const uj: any = await unmarked.json();
    check('unmarked refresh → 400 invalid_grant (fails VISIBLY, never __default__)',
      unmarked.status === 400 && uj.error === 'invalid_grant', JSON.stringify(uj).slice(0, 200));

    const badGrant = await fetch('https://connect.stripe.com/oauth/token', form({ grant_type: 'password' }));
    check('unknown grant_type → 400', badGrant.status === 400);
  }

  // ── CASE 4 — signed webhook builder round-trips the REAL verifier ──────────
  console.log('\nCASE 4 — buildStripeWebhook ↔ verifyStripeSignature');
  {
    const secret = 'whsec_mock_provider_cloud_signing_secret';
    const signed = buildStripeWebhook({ id: 'evt_1', type: 'invoice.payment_failed' }, secret, Math.floor(Date.now() / 1000));
    check('verifier accepts the signed delivery', verifyStripeSignature(signed.rawBody, signed.headerValue, secret));
    check('verifier rejects a tampered body', !verifyStripeSignature(signed.rawBody + 'x', signed.headerValue, secret));
  }

  // ── CASE 5 — flag off ⇒ every mock surface inert ────────────────────────────
  console.log('\nCASE 5 — MOCK_PROVIDER_CLOUD unset ⇒ gated off');
  {
    delete process.env.MOCK_PROVIDER_CLOUD;
    delete process.env.STRIPE_OAUTH_CLIENT_ID;
    delete process.env.STRIPE_OAUTH_CLIENT_SECRET;

    check('isMockOAuthConnectable(stripe) false', !isMockOAuthConnectable('stripe'));

    const ctx: Ctx = { pendingRows: [], published: [], activations: [], queries: [] };
    const controller = buildController(ctx);

    const authRes = makeRes();
    await controller.oauthMockAuthorize({ ...HOST, params: { kind: 'stripe' }, query: { state: 'x' }, path: '/t' } as any, authRes);
    check('mock-authorize → 404', authRes.statusCode === 404, authRes.statusCode);

    const whRes = makeRes();
    await controller.mockWebhook({
      ...HOST, params: {}, path: '/t', headers: {},
      body: { kind: 'stripe', bindingId: crypto.randomUUID(), event: {} },
      principal: { id: PRINCIPAL, type: 'human' }, ctx: { workspaceId: WS },
    } as any, whRes);
    check('mock/webhook → 404', whRes.statusCode === 404, whRes.statusCode);

    const startRes = makeRes();
    await controller.oauthStart({
      ...HOST, params: { kind: 'stripe' }, body: {}, path: '/t',
      principal: { id: PRINCIPAL, type: 'human' }, ctx: { workspaceId: WS },
      accepts: (t: string) => t === 'json',
    } as any, startRes);
    check('oauthStart → 503 oauth-not-configured (real behavior restored)', startRes.statusCode === 503, startRes.statusCode);
  }

  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
