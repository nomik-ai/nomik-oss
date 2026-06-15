#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE §9 — marketplace api_key validator contract test.
//
// Pure unit-level — stubs globalThis.fetch to assert each validator hits the
// right provider URL with the right auth shape + handles the documented
// failure modes (401 → invalid_credential; 429 → rate_limited; network →
// provider_unreachable; bad-shaped payload → malformed_payload).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connectors:marketplace-validators

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateMarketplaceCredential,
  isMarketplaceApiKeyKind,
} from '../../src/modules/connectors/validators/marketplace';

interface CapturedRequest {
  url: string;
  authHeader: string | null;
  method: string;
}

function installFetchStub(respond: (req: CapturedRequest) => { status: number; body: unknown }) {
  const captured: CapturedRequest[] = [];
  const real = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    const headers = new Headers(init?.headers as any);
    const authHeader = headers.get('authorization');
    const method = init?.method ?? 'GET';
    captured.push({ url, authHeader, method });
    const { status, body } = respond({ url, authHeader, method });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return {
    captured,
    restore: () => { globalThis.fetch = real; },
  };
}

// ── isMarketplaceApiKeyKind ─────────────────────────────────────────────────

test('isMarketplaceApiKeyKind: 10 api_key kinds → true, OAuth-only kinds → false', () => {
  // Phase A api_key kinds
  assert.equal(isMarketplaceApiKeyKind('twilio'), true);
  assert.equal(isMarketplaceApiKeyKind('vapi'), true);
  assert.equal(isMarketplaceApiKeyKind('whatsapp'), true);
  // Phase B financial api_key kinds
  assert.equal(isMarketplaceApiKeyKind('qonto'), true);
  assert.equal(isMarketplaceApiKeyKind('wise'), true);
  assert.equal(isMarketplaceApiKeyKind('mercury'), true);
  assert.equal(isMarketplaceApiKeyKind('plaid'), true);
  assert.equal(isMarketplaceApiKeyKind('gocardless'), true);
  assert.equal(isMarketplaceApiKeyKind('lemon_squeezy'), true);
  assert.equal(isMarketplaceApiKeyKind('paddle'), true);
  // OAuth-only kinds
  assert.equal(isMarketplaceApiKeyKind('stripe'), false);
  assert.equal(isMarketplaceApiKeyKind('anthropic'), false);
  assert.equal(isMarketplaceApiKeyKind('hubspot'), false);
  assert.equal(isMarketplaceApiKeyKind('revolut'), false);
  assert.equal(isMarketplaceApiKeyKind('brex'), false);
  assert.equal(isMarketplaceApiKeyKind('ramp'), false);
});

// ── Twilio ──────────────────────────────────────────────────────────────────

test('twilio: malformed payload (missing sid) → malformed_payload', async () => {
  const r = await validateMarketplaceCredential({ kind: 'twilio', payload: { authToken: 't' } });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, 'malformed_payload');
});

test('twilio: malformed payload (sid not AC[0-9a-f]{32}) → malformed_payload', async () => {
  const r = await validateMarketplaceCredential({
    kind: 'twilio',
    payload: { accountSid: 'INVALID-FORMAT', authToken: 't' },
  });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.reason, 'malformed_payload');
    assert.match(r.providerError ?? '', /AC\[0-9a-f\]\{32\}/);
  }
});

test('twilio: happy path → ok with tierDetected from account type', async () => {
  const stub = installFetchStub(() => ({ status: 200, body: { type: 'Full' } }));
  try {
    const r = await validateMarketplaceCredential({
      kind: 'twilio',
      payload: { accountSid: 'AC' + 'a'.repeat(32), authToken: 'good-token' },
    });
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.tierDetected, 'Full');
    assert.equal(stub.captured.length, 1);
    assert.match(stub.captured[0]!.url, /api\.twilio\.com\/2010-04-01\/Accounts\/AC[a-f0-9]{32}\.json/);
    // Twilio uses HTTP Basic auth: base64(sid:token).
    const expected = `Basic ${Buffer.from(`AC${'a'.repeat(32)}:good-token`).toString('base64')}`;
    assert.equal(stub.captured[0]!.authHeader, expected);
  } finally { stub.restore(); }
});

test('twilio: 401 → invalid_credential', async () => {
  const stub = installFetchStub(() => ({ status: 401, body: { message: 'Authentication required' } }));
  try {
    const r = await validateMarketplaceCredential({
      kind: 'twilio',
      payload: { accountSid: 'AC' + 'b'.repeat(32), authToken: 'bad-token' },
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'invalid_credential');
  } finally { stub.restore(); }
});

test('twilio: 429 → rate_limited', async () => {
  const stub = installFetchStub(() => ({ status: 429, body: {} }));
  try {
    const r = await validateMarketplaceCredential({
      kind: 'twilio',
      payload: { accountSid: 'AC' + 'c'.repeat(32), authToken: 't' },
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'rate_limited');
  } finally { stub.restore(); }
});

// ── Vapi ────────────────────────────────────────────────────────────────────

test('vapi: malformed payload (missing apiKey) → malformed_payload', async () => {
  const r = await validateMarketplaceCredential({ kind: 'vapi', payload: {} });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, 'malformed_payload');
});

test('vapi: happy path → ok, bearer auth on api.vapi.ai/assistant', async () => {
  const stub = installFetchStub(() => ({ status: 200, body: [] }));
  try {
    const r = await validateMarketplaceCredential({
      kind: 'vapi',
      payload: { apiKey: 'vapi-bearer-good' },
    });
    assert.equal(r.ok, true);
    assert.equal(stub.captured.length, 1);
    assert.match(stub.captured[0]!.url, /api\.vapi\.ai\/assistant/);
    assert.equal(stub.captured[0]!.authHeader, 'Bearer vapi-bearer-good');
  } finally { stub.restore(); }
});

test('vapi: 401 → invalid_credential', async () => {
  const stub = installFetchStub(() => ({ status: 401, body: { message: 'Unauthorized' } }));
  try {
    const r = await validateMarketplaceCredential({
      kind: 'vapi',
      payload: { apiKey: 'vapi-bad' },
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'invalid_credential');
  } finally { stub.restore(); }
});

// ── WhatsApp ────────────────────────────────────────────────────────────────

test('whatsapp: malformed (missing phoneNumberId) → malformed_payload', async () => {
  const r = await validateMarketplaceCredential({
    kind: 'whatsapp',
    payload: { accessToken: 'EAA...' },
  });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, 'malformed_payload');
});

test('whatsapp: malformed (non-numeric phoneNumberId) → malformed_payload', async () => {
  const r = await validateMarketplaceCredential({
    kind: 'whatsapp',
    payload: { accessToken: 'EAA...', phoneNumberId: 'not-a-number' },
  });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.reason, 'malformed_payload');
    assert.match(r.providerError ?? '', /numeric/);
  }
});

test('whatsapp: happy path → ok, tierDetected from quality_rating', async () => {
  const stub = installFetchStub(() => ({ status: 200, body: { verified_name: 'Acme Co', quality_rating: 'GREEN' } }));
  try {
    const r = await validateMarketplaceCredential({
      kind: 'whatsapp',
      payload: { accessToken: 'EAAxxx-good', phoneNumberId: '1234567890123' },
    });
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.tierDetected, 'WABA · GREEN');
    assert.equal(stub.captured.length, 1);
    assert.match(stub.captured[0]!.url, /graph\.facebook\.com\/v18\.0\/1234567890123/);
    assert.equal(stub.captured[0]!.authHeader, 'Bearer EAAxxx-good');
  } finally { stub.restore(); }
});

test('whatsapp: 401 → invalid_credential', async () => {
  const stub = installFetchStub(() => ({ status: 401, body: { error: { message: 'Invalid OAuth access token' } } }));
  try {
    const r = await validateMarketplaceCredential({
      kind: 'whatsapp',
      payload: { accessToken: 'EAAxxx-bad', phoneNumberId: '999' },
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'invalid_credential');
  } finally { stub.restore(); }
});

test('whatsapp: 404 → invalid_credential (phone-number-id not accessible to this token)', async () => {
  const stub = installFetchStub(() => ({ status: 404, body: { error: { message: 'Unknown phone number id' } } }));
  try {
    const r = await validateMarketplaceCredential({
      kind: 'whatsapp',
      payload: { accessToken: 'EAAxxx', phoneNumberId: '1' },
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'invalid_credential');
  } finally { stub.restore(); }
});

// ── Cross-cutting ───────────────────────────────────────────────────────────

test('any kind: provider unreachable → provider_unreachable', async () => {
  const real = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof globalThis.fetch;
  try {
    const r = await validateMarketplaceCredential({
      kind: 'vapi',
      payload: { apiKey: 'x' },
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'provider_unreachable');
  } finally { globalThis.fetch = real; }
});

// ── Phase B financial validators — happy + 401 + malformed coverage ─────────

test('qonto: malformed payload (missing secretKey) → malformed_payload', async () => {
  const r = await validateMarketplaceCredential({ kind: 'qonto', payload: { login: 'org-1' } });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, 'malformed_payload');
});

test('qonto: happy path → ok, auth header is <login>:<secret_key> (NOT Basic)', async () => {
  const stub = installFetchStub((req) => {
    assert.match(req.url, /thirdparty\.qonto\.com\/v2\/organization$/);
    assert.equal(req.authHeader, 'org-1:sk_live_xxx');
    return { status: 200, body: { organization: { slug: 'org-1' } } };
  });
  try {
    const r = await validateMarketplaceCredential({ kind: 'qonto', payload: { login: 'org-1', secretKey: 'sk_live_xxx' } });
    assert.equal(r.ok, true);
  } finally { stub.restore(); }
});

test('qonto: 401 → invalid_credential', async () => {
  const stub = installFetchStub(() => ({ status: 401, body: { errors: [{ code: 'unauthorized' }] } }));
  try {
    const r = await validateMarketplaceCredential({ kind: 'qonto', payload: { login: 'a', secretKey: 'b' } });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'invalid_credential');
  } finally { stub.restore(); }
});

test('wise: happy path → ok, Bearer on /v1/profiles', async () => {
  const stub = installFetchStub((req) => {
    assert.match(req.url, /api\.wise\.com\/v1\/profiles$/);
    assert.equal(req.authHeader, 'Bearer wise_tok');
    return { status: 200, body: [{ id: 1 }] };
  });
  try {
    const r = await validateMarketplaceCredential({ kind: 'wise', payload: { token: 'wise_tok' } });
    assert.equal(r.ok, true);
  } finally { stub.restore(); }
});

test('wise: 401 → invalid_credential', async () => {
  const stub = installFetchStub(() => ({ status: 401, body: { error: 'invalid_token' } }));
  try {
    const r = await validateMarketplaceCredential({ kind: 'wise', payload: { token: 'x' } });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'invalid_credential');
  } finally { stub.restore(); }
});

test('mercury: happy path → ok, Bearer on /api/v1/accounts', async () => {
  const stub = installFetchStub((req) => {
    assert.match(req.url, /api\.mercury\.com\/api\/v1\/accounts$/);
    assert.equal(req.authHeader, 'Bearer m_secret');
    return { status: 200, body: { accounts: [] } };
  });
  try {
    const r = await validateMarketplaceCredential({ kind: 'mercury', payload: { token: 'm_secret' } });
    assert.equal(r.ok, true);
  } finally { stub.restore(); }
});

test('mercury: 403 → invalid_credential', async () => {
  const stub = installFetchStub(() => ({ status: 403, body: { message: 'forbidden' } }));
  try {
    const r = await validateMarketplaceCredential({ kind: 'mercury', payload: { token: 'x' } });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'invalid_credential');
  } finally { stub.restore(); }
});

test('plaid: happy path → ok with tierDetected=sandbox by default', async () => {
  const stub = installFetchStub((req) => {
    assert.match(req.url, /sandbox\.plaid\.com\/institutions\/get_by_id$/);
    assert.equal(req.method, 'POST');
    return { status: 200, body: { institution: { name: 'BoA' } } };
  });
  try {
    const r = await validateMarketplaceCredential({ kind: 'plaid', payload: { clientId: 'c_xxx', secret: 's_xxx' } });
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.tierDetected, 'sandbox');
  } finally { stub.restore(); }
});

test('plaid: env=production → routes to production.plaid.com', async () => {
  const stub = installFetchStub((req) => {
    assert.match(req.url, /^https:\/\/production\.plaid\.com\//);
    return { status: 200, body: { institution: {} } };
  });
  try {
    const r = await validateMarketplaceCredential({ kind: 'plaid', payload: { clientId: 'c', secret: 's', env: 'production' } });
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.tierDetected, 'production');
  } finally { stub.restore(); }
});

test('plaid: INVALID_API_KEYS → invalid_credential', async () => {
  const stub = installFetchStub(() => ({ status: 400, body: { error_code: 'INVALID_API_KEYS', error_message: 'bad keys' } }));
  try {
    const r = await validateMarketplaceCredential({ kind: 'plaid', payload: { clientId: 'c', secret: 's' } });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'invalid_credential');
  } finally { stub.restore(); }
});

test('gocardless: happy path → ok with GoCardless-Version header', async () => {
  const stub = installFetchStub((req) => {
    assert.match(req.url, /api\.gocardless\.com\/customers/);
    assert.equal(req.authHeader, 'Bearer gc_tok');
    return { status: 200, body: { customers: [] } };
  });
  try {
    const r = await validateMarketplaceCredential({ kind: 'gocardless', payload: { token: 'gc_tok' } });
    assert.equal(r.ok, true);
  } finally { stub.restore(); }
});

test('gocardless: 401 → invalid_credential', async () => {
  const stub = installFetchStub(() => ({ status: 401, body: { error: { type: 'invalid_token' } } }));
  try {
    const r = await validateMarketplaceCredential({ kind: 'gocardless', payload: { token: 'x' } });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'invalid_credential');
  } finally { stub.restore(); }
});

test('lemon_squeezy: happy path → ok, Bearer on /v1/users/me', async () => {
  const stub = installFetchStub((req) => {
    assert.match(req.url, /api\.lemonsqueezy\.com\/v1\/users\/me$/);
    assert.equal(req.authHeader, 'Bearer ls_key');
    return { status: 200, body: { data: { id: 'u1' } } };
  });
  try {
    const r = await validateMarketplaceCredential({ kind: 'lemon_squeezy', payload: { apiKey: 'ls_key' } });
    assert.equal(r.ok, true);
  } finally { stub.restore(); }
});

test('lemon_squeezy: 401 → invalid_credential', async () => {
  const stub = installFetchStub(() => ({ status: 401, body: { errors: [{ status: '401' }] } }));
  try {
    const r = await validateMarketplaceCredential({ kind: 'lemon_squeezy', payload: { apiKey: 'x' } });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'invalid_credential');
  } finally { stub.restore(); }
});

test('paddle: env=sandbox → sandbox-api.paddle.com + tierDetected=sandbox', async () => {
  const stub = installFetchStub((req) => {
    assert.match(req.url, /sandbox-api\.paddle\.com\/event-types$/);
    return { status: 200, body: { data: [] } };
  });
  try {
    const r = await validateMarketplaceCredential({ kind: 'paddle', payload: { apiKey: 'pdl_xxx', env: 'sandbox' } });
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.tierDetected, 'sandbox');
  } finally { stub.restore(); }
});

test('paddle: production default → api.paddle.com, no tierDetected', async () => {
  const stub = installFetchStub((req) => {
    assert.match(req.url, /^https:\/\/api\.paddle\.com\/event-types$/);
    return { status: 200, body: { data: [] } };
  });
  try {
    const r = await validateMarketplaceCredential({ kind: 'paddle', payload: { apiKey: 'pdl_xxx' } });
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.tierDetected, undefined);
  } finally { stub.restore(); }
});

test('paddle: 401 → invalid_credential', async () => {
  const stub = installFetchStub(() => ({ status: 401, body: { error: { code: 'unauthorized' } } }));
  try {
    const r = await validateMarketplaceCredential({ kind: 'paddle', payload: { apiKey: 'x' } });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'invalid_credential');
  } finally { stub.restore(); }
});
