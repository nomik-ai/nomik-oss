#!/usr/bin/env tsx
// WS-CONNECTORS — OAuth refresh lifecycle (oauthRefresh.ensureFreshOAuthCredential).
//
// The connector-agnostic refresh path that keeps a 24/7 fleet acting past the
// ~1h Google access-token expiry. Mocks global fetch + a fake db — never hits
// Google or Postgres.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureFreshOAuthCredential, OAuthRefreshError } from '../../src/modules/connectors/oauthRefresh';
import { getConnector } from '../../src/modules/connectors/registry';

process.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET = 'test-client-secret';

const WS = '00000000-0000-4000-8000-000000000001';
const connector = getConnector('google_workspace')!;
const VAULT_REF = 'connector:google_workspace:b1';

function fakeDb() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params: params ?? [] });
      return { rows: [], rowCount: 0 };
    },
  } as any;
}

function stubFetch(impl: (...a: any[]) => Promise<Response>): () => void {
  const orig = globalThis.fetch;
  (globalThis as any).fetch = impl;
  return () => { (globalThis as any).fetch = orig; };
}

const base = (cred: unknown, bindingId = 'b1') => ({
  workspaceId: WS, bindingId, vaultRef: VAULT_REF, connector, credential: cred,
});

test('fresh token is returned unchanged — no refresh, no db write', async () => {
  const db = fakeDb();
  let fetched = false;
  const restore = stubFetch(async () => { fetched = true; return new Response('{}', { status: 200 }); });
  const cred = { access_token: 'a', refresh_token: 'r', expiry_date: Date.now() + 3_600_000 };
  const out = await ensureFreshOAuthCredential({ db }, base(cred));
  restore();
  assert.equal(out, cred);
  assert.equal(fetched, false);
  assert.equal(db.calls.length, 0);
});

test('api-key (string) credential is a no-op', async () => {
  const db = fakeDb();
  const out = await ensureFreshOAuthCredential({ db }, base('sk-some-api-key'));
  assert.equal(out, 'sk-some-api-key');
  assert.equal(db.calls.length, 0);
});

test('credential without a refresh_token is a no-op', async () => {
  const db = fakeDb();
  let fetched = false;
  const restore = stubFetch(async () => { fetched = true; return new Response('{}', { status: 200 }); });
  const out = await ensureFreshOAuthCredential({ db }, base({ access_token: 'a', expiry_date: 0 }));
  restore();
  assert.deepEqual(out, { access_token: 'a', expiry_date: 0 });
  assert.equal(fetched, false);
});

test('expiring token is refreshed, rotated to vault, refresh_token preserved', async () => {
  const db = fakeDb();
  let body = '';
  const restore = stubFetch(async (_url: string, init: any) => {
    body = String(init?.body ?? '');
    return new Response(JSON.stringify({ access_token: 'NEW', expires_in: 3599 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  });
  const cred = { access_token: 'OLD', refresh_token: 'r-tok', expiry_date: Date.now() - 1000 };
  const out: any = await ensureFreshOAuthCredential({ db }, base(cred));
  restore();
  assert.equal(out.access_token, 'NEW');
  assert.equal(out.refresh_token, 'r-tok'); // Google omits it on refresh — we keep the original
  assert.ok(typeof out.expiry_date === 'number' && out.expiry_date > Date.now());
  assert.match(body, /grant_type=refresh_token/);
  assert.ok(db.calls.some((c) => /UPDATE workspace\.vault_secrets/.test(c.sql)), 'vault was re-encrypted');
});

test('invalid_grant marks the binding broken and throws', async () => {
  const db = fakeDb();
  const restore = stubFetch(async () => new Response('{"error":"invalid_grant"}', { status: 400 }));
  const cred = { access_token: 'OLD', refresh_token: 'dead', expiry_date: 0 };
  await assert.rejects(
    () => ensureFreshOAuthCredential({ db }, base(cred, 'bx')),
    (e: unknown) => e instanceof OAuthRefreshError && e.invalidGrant === true,
  );
  restore();
  assert.ok(
    db.calls.some((c) => /UPDATE workspace\.connector_binding SET status = 'broken'/.test(c.sql) && (c.params as unknown[])[0] === 'bx'),
    'binding bx flipped to broken',
  );
});
