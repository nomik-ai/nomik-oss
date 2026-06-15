#!/usr/bin/env tsx
// Integration test — MESSAGE-CORRECTION-SPEC — `correctsId` round-trips through the operator HTTP
// pipeline and real JetStream.
//
// WHY THIS EXISTS (closes risk R1, pipeline A): a correction is a normal appended message carrying
// one optional scalar `correctsId`. On the operator path that scalar must be threaded through FOUR
// fixed-shape object literals (controller body-read → app-service opts → gateway destructure →
// published ChatMessage literal). Miss ANY ONE and the field is silently dropped on read while the
// POST still 201s — the exact "runId-dropped" trap this codebase has hit before. This test drives
// the real stack end-to-end and asserts the field survives POST → JetStream → history read.
//
// Flow:
//   1. login → first owned workspace.
//   2. POST /channels                 → a fresh group (no agents → deterministic, no fan-out noise).
//   3. POST /channels/:id/messages    → the ORIGINAL message; capture its server id.
//   4. POST /channels/:id/messages    → a CORRECTION carrying correctsId=<original id>.
//                                       Assert 201 + the returned message echoes correctsId.
//   5. GET  /channels/:id/messages    → assert the correction row in history carries correctsId,
//                                       and the original does NOT (it's a normal message).
//
// PREREQS (same as test:channel-system-roundtrip):
//   • accounts-api :3101 · workspaces-api :3103 · runtime-api :3104 running
//   • admin@agentworkspace.dev / Admin123!Pass seeded AND owner of ≥1 workspace.
//
// Run:
//   pnpm --filter @agentworkspace/runtime-api run test:channel-correction-roundtrip

import { test } from 'node:test';
import assert from 'node:assert/strict';

const ACCOUNTS_URL = process.env.ACCOUNTS_URL ?? 'http://localhost:3101';
const WORKSPACES_URL = process.env.WORKSPACES_URL ?? 'http://localhost:3103';
const RUNTIME_URL = process.env.RUNTIME_URL ?? 'http://localhost:3104';

const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? 'admin@agentworkspace.dev';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'Admin123!Pass';

interface RawMessage {
  kind?: 'chat' | 'system';
  id: string;
  from?: string;
  content?: string;
  correctsId?: string;
}

async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${ACCOUNTS_URL}/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  assert.equal(res.status, 200, `login failed: ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  const tokens = (body.data as { tokens?: { accessToken?: string } } | undefined)?.tokens;
  assert.ok(tokens?.accessToken, 'login response missing data.tokens.accessToken');
  return tokens.accessToken;
}

async function firstOwnedWorkspaceId(token: string): Promise<string> {
  if (process.env.WORKSPACE_ID) return process.env.WORKSPACE_ID;
  const res = await fetch(`${WORKSPACES_URL}/v1/workspaces`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200, `list workspaces failed: ${res.status}`);
  const body = (await res.json()) as { data?: { workspaces?: Array<{ id: string }> } };
  const wsId = body.data?.workspaces?.[0]?.id;
  assert.ok(wsId, 'admin user has no workspaces — seed/setup issue');
  return wsId;
}

test('correctsId round-trips through the operator HTTP pipeline + JetStream', async () => {
  const token = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
  const wsId = await firstOwnedWorkspaceId(token);
  const auth = { Authorization: `Bearer ${token}`, 'X-Workspace-Id': wsId } as Record<string, string>;

  // ── 1. CREATE a fresh group (no agents → no fan-out noise) ────────────────
  const createRes = await fetch(`${RUNTIME_URL}/api/sandbox/channels`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: `correction-rt-${Date.now()}`, memberIds: [] }),
  });
  assert.equal(createRes.status, 201, `POST /channels expected 201, got ${createRes.status}`);
  const channelId = ((await createRes.json()) as { data?: { channel?: { id: string } } }).data?.channel?.id;
  assert.ok(channelId?.startsWith('grp.'), `created channel id missing/wrong shape: ${channelId}`);

  const cleanup = async () => {
    try { await fetch(`${RUNTIME_URL}/api/sandbox/channels/${encodeURIComponent(channelId!)}`, { method: 'DELETE', headers: auth }); }
    catch { /* swallow */ }
  };

  try {
    // ── 2. POST the ORIGINAL message; capture its server id ─────────────────
    const origRes = await fetch(`${RUNTIME_URL}/api/sandbox/channels/${encodeURIComponent(channelId!)}/messages`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'pay invoice #204', clientId: `orig-${Date.now()}` }),
    });
    assert.equal(origRes.status, 201, `POST original expected 201, got ${origRes.status}`);
    const origMsg = ((await origRes.json()) as { data?: { message?: RawMessage } }).data?.message;
    assert.ok(origMsg?.id, 'original POST response missing data.message.id');
    assert.equal(origMsg!.correctsId, undefined, 'a normal message must NOT carry correctsId');

    // ── 3. POST the CORRECTION carrying correctsId=<original id> ─────────────
    const corrRes = await fetch(`${RUNTIME_URL}/api/sandbox/channels/${encodeURIComponent(channelId!)}/messages`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Correction: make that #205', clientId: `corr-${Date.now()}`, correctsId: origMsg!.id }),
    });
    assert.equal(corrRes.status, 201, `POST correction expected 201, got ${corrRes.status}`);
    const corrBody = (await corrRes.json()) as { data?: { message?: RawMessage; delivered?: string[] } };
    const corrMsg = corrBody.data?.message;
    // The returned message must echo correctsId (proves controller → gateway → published literal).
    assert.equal(corrMsg?.correctsId, origMsg!.id, 'correction POST response did not echo correctsId — a fixed-shape literal dropped it');
    // NOTE: a correction is a NORMAL message for routing (it dispatches by the channel's usual rules,
    // so the operator can fix-and-re-engage an agent). This channel has no agents, so `delivered` is
    // [] simply because there's no responder — we deliberately do NOT assert correction-specific
    // dispatch behavior here (that's governed by channel policy, covered elsewhere).

    await new Promise((r) => setTimeout(r, 200)); // let the JetStream publish settle before read

    // ── 4. GET history → the correction row must carry correctsId; the original must not ──
    const histRes = await fetch(`${RUNTIME_URL}/api/sandbox/channels/${encodeURIComponent(channelId!)}/messages?limit=80`, { headers: auth });
    assert.equal(histRes.status, 200, `GET /messages expected 200, got ${histRes.status}`);
    const messages = ((await histRes.json()) as { data?: { messages?: RawMessage[] } }).data?.messages ?? [];

    const corrInHistory = messages.find((m) => m.id === corrMsg!.id);
    assert.ok(corrInHistory, 'correction row missing from history');
    assert.equal(corrInHistory!.correctsId, origMsg!.id, 'correctsId did NOT survive the JetStream read boundary (parseChannelMessage / read mapper dropped it)');

    const origInHistory = messages.find((m) => m.id === origMsg!.id);
    assert.ok(origInHistory, 'original row missing from history');
    assert.equal(origInHistory!.correctsId, undefined, 'the original (corrected) message must not carry correctsId');
  } finally {
    await cleanup();
  }
});
