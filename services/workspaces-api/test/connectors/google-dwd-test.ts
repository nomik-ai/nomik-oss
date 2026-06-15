#!/usr/bin/env tsx
// WS-CONNECTORS — Google Workspace domain-wide delegation: deriver validation +
// the impersonating client-factory selection. Fully mocked — never hits Google.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  googleWorkspaceDwdDeriver,
  __setGoogleWorkspaceDwdVerifier,
} from '../../src/modules/connectors/adapters/google_workspace/dwdSetup';
import {
  getGoogleWorkspaceClient,
  __setGoogleWorkspaceClientFactory,
} from '../../src/modules/connectors/adapters/google_workspace/client';
import { gmailApiAction } from '../../src/modules/connectors/adapters/google_workspace/actions';
import type { ConnectorActionContext } from '../../src/modules/connectors/types';

const SA = {
  type: 'service_account',
  project_id: 'proj',
  client_email: 'svc@proj.iam.gserviceaccount.com',
  private_key: '-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n',
};
const dctx = { workspaceId: '00000000-0000-4000-8000-000000000001', principalId: 'p' } as any;

// ── deriver ────────────────────────────────────────────────────────────────

test('dwd deriver: valid input + impersonation OK → persistable payload', async () => {
  __setGoogleWorkspaceDwdVerifier(async () => ({ ok: true, email: 'agents@company.com' }));
  const r = await googleWorkspaceDwdDeriver.derive(
    { service_account_key: SA, domain: 'company.com', default_subject: 'agents@company.com' }, dctx);
  __setGoogleWorkspaceDwdVerifier(null);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.payload.default_subject, 'agents@company.com');
    assert.equal(r.payload.domain, 'company.com');
    assert.equal((r.payload.sa_key as any).client_email, SA.client_email);
    assert.match(String(r.tierDetected), /company\.com/);
  }
});

test('dwd deriver: SA key as a JSON string parses + infers domain from subject', async () => {
  __setGoogleWorkspaceDwdVerifier(async () => ({ ok: true }));
  const r = await googleWorkspaceDwdDeriver.derive(
    { service_account_key: JSON.stringify(SA), default_subject: 'a@company.com' }, dctx);
  __setGoogleWorkspaceDwdVerifier(null);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.payload.domain, 'company.com');
});

test('dwd deriver: malformed SA key (no private_key) → invalid_input', async () => {
  const r = await googleWorkspaceDwdDeriver.derive(
    { service_account_key: { client_email: 'x@y.iam.gserviceaccount.com' } as any, default_subject: 'a@company.com' }, dctx);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, 'invalid_input');
});

test('dwd deriver: bad default_subject → invalid_input', async () => {
  const r = await googleWorkspaceDwdDeriver.derive(
    { service_account_key: SA, default_subject: 'not-an-email' }, dctx);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, 'invalid_input');
});

test('dwd deriver: impersonation rejected → invalid_credential (surfaces provider error)', async () => {
  __setGoogleWorkspaceDwdVerifier(async () => ({ ok: false, error: 'unauthorized_client' }));
  const r = await googleWorkspaceDwdDeriver.derive(
    { service_account_key: SA, default_subject: 'a@company.com' }, dctx);
  __setGoogleWorkspaceDwdVerifier(null);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.reason, 'invalid_credential');
    assert.match(String(r.providerError), /unauthorized_client/);
  }
});

// ── client factory selection ─────────────────────────────────────────────────

function capturedAuth(ctx: ConnectorActionContext, subjectOverride?: string): any {
  let captured: any;
  __setGoogleWorkspaceClientFactory((auth) => { captured = auth; return { gmail: {}, drive: {}, calendar: {} } as any; });
  try { getGoogleWorkspaceClient(ctx, subjectOverride); } finally { __setGoogleWorkspaceClientFactory(null); }
  return captured;
}

const dwdCred = { sa_key: SA, domain: 'company.com', default_subject: 'agents@company.com' };
const baseCtx = { bindingId: 'b', workspaceId: 'w', principalId: 'p' };

test('client: google_dwd impersonates default_subject via a JWT auth', () => {
  const auth = capturedAuth({ ...baseCtx, authMode: 'google_dwd', credential: dwdCred } as ConnectorActionContext);
  assert.equal(auth.subject, 'agents@company.com');
  assert.equal(auth.email, SA.client_email);
});

test('client: google_dwd subjectOverride impersonates that specific user', () => {
  const auth = capturedAuth({ ...baseCtx, authMode: 'google_dwd', credential: dwdCred } as ConnectorActionContext, 'alice@company.com');
  assert.equal(auth.subject, 'alice@company.com');
});

test('client: oauth path builds an OAuth2 client (no impersonation subject)', () => {
  const auth = capturedAuth({ ...baseCtx, authMode: 'oauth', credential: { access_token: 'ya29.x' } } as ConnectorActionContext);
  assert.equal(auth.subject, undefined);
});

test('client: google_dwd with no subject throws (fails closed)', () => {
  assert.throws(() => getGoogleWorkspaceClient(
    { ...baseCtx, authMode: 'google_dwd', credential: { sa_key: SA, default_subject: '' } } as ConnectorActionContext));
})

// ── as_user threads through the passthrough action → impersonation ───────────

test('gmail_api: input schema accepts as_user', () => {
  const parsed = (gmailApiAction.inputSchema as any).safeParse({ method: 'users.getProfile', as_user: 'alice@company.com' })
  assert.equal(parsed.success, true)
  assert.equal(parsed.data.as_user, 'alice@company.com')
})

test('gmail_api: as_user impersonates that employee (DWD passthrough → JWT subject)', async () => {
  let capturedSubject: string | undefined
  __setGoogleWorkspaceClientFactory((auth: any) => {
    capturedSubject = auth?.subject
    return { gmail: { users: { getProfile: async () => ({ data: { emailAddress: 'x' } }) } }, drive: {}, calendar: {} } as any
  })
  await gmailApiAction.handler(
    { method: 'users.getProfile', params: { userId: 'me' }, as_user: 'alice@company.com' } as any,
    { ...baseCtx, authMode: 'google_dwd', credential: dwdCred } as ConnectorActionContext,
  )
  __setGoogleWorkspaceClientFactory(null)
  assert.equal(capturedSubject, 'alice@company.com')
})

test('gmail_api: no as_user falls back to the connection default mailbox', async () => {
  let capturedSubject: string | undefined
  __setGoogleWorkspaceClientFactory((auth: any) => {
    capturedSubject = auth?.subject
    return { gmail: { users: { getProfile: async () => ({ data: {} }) } }, drive: {}, calendar: {} } as any
  })
  await gmailApiAction.handler(
    { method: 'users.getProfile', params: { userId: 'me' } } as any,
    { ...baseCtx, authMode: 'google_dwd', credential: dwdCred } as ConnectorActionContext,
  )
  __setGoogleWorkspaceClientFactory(null)
  assert.equal(capturedSubject, 'agents@company.com')
});
