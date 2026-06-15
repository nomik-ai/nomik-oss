#!/usr/bin/env tsx
// Integration test — channel system messages round-trip through real JetStream.
//
// The producer-side test (`test:channel-system-messages`) covers diffChannel in isolation. This
// test closes the consumer-side hole: a malformed system row would have crashed the read mapper
// before — `fetchSubjectPage<any>` + assumed-chat fields → `aliasOf(undefined)` etc. This test
// proves the read boundary (now `parseChannelMessage` + branch on `kind`) gives back proper
// `SystemMessage` envelopes.
//
// Flow:
//   1. login → first owned workspace.
//   2. POST /channels        → produces a `channel_created` system row.
//   3. PATCH /channels/:id   → produces a `title_changed` system row.
//   4. POST  /channels/:id/messages → produces a chat row.
//   5. GET   /channels/:id/messages → assert: 1 chat with from/content set,
//                                            1+ system rows with kind: 'system',
//                                            no system row carries garbage `from`/`content`.
//
// PREREQS (mirrors test:group-create-repro in the same dir):
//   • accounts-api running     (default :3101)
//   • workspaces-api running   (default :3103)
//   • runtime-api running      (default :3104)
//   • admin@agentworkspace.dev / Admin123!Pass seeded (services/accounts-api seed.ts) AND owner
//     of at least one workspace.
//
// Run:
//   pnpm --filter @agentworkspace/runtime-api run test:channel-system-roundtrip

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
  channelId: string;
  timestamp: string;
  // chat fields (absent on system rows)
  from?: string;
  fromAlias?: string;
  mentions?: unknown[];
  content?: string;
  // system fields (absent on chat rows)
  event?: string;
  actorId?: string;
  targetIds?: string[];
  detail?: { title?: string; archived?: boolean; policy?: unknown };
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
  const res = await fetch(`${WORKSPACES_URL}/v1/workspaces`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200, `list workspaces failed: ${res.status}`);
  const body = (await res.json()) as { data?: { workspaces?: Array<{ id: string }> } };
  const wsId = body.data?.workspaces?.[0]?.id;
  assert.ok(wsId, 'admin user has no workspaces — seed/setup issue');
  return wsId;
}

test('system rows round-trip through JetStream: create + rename + chat → history returns typed envelopes', async () => {
  const token = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
  const wsId = await firstOwnedWorkspaceId(token);

  const auth = {
    Authorization: `Bearer ${token}`,
    'X-Workspace-Id': wsId,
  } as Record<string, string>;

  // ── 1. CREATE the group (publishes a `channel_created` system row) ───────
  const initialTitle = `roundtrip-${Date.now()}`;
  const createRes = await fetch(`${RUNTIME_URL}/api/sandbox/channels`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: initialTitle, memberIds: [] }),
  });
  assert.equal(createRes.status, 201, `POST /channels expected 201, got ${createRes.status}`);
  const createBody = (await createRes.json()) as { data?: { channel?: { id: string } } };
  const channelId = createBody.data?.channel?.id;
  assert.ok(channelId?.startsWith('grp.'), `created channel id missing or wrong shape: ${channelId}`);

  // Cleanup on any later failure.
  const cleanup = async () => {
    try { await fetch(`${RUNTIME_URL}/api/sandbox/channels/${encodeURIComponent(channelId!)}`, { method: 'DELETE', headers: auth }); }
    catch { /* swallow */ }
  };

  try {
    // ── 2. RENAME the group (publishes a `title_changed` system row) ──────
    const renamedTitle = `${initialTitle}-renamed`;
    const patchRes = await fetch(`${RUNTIME_URL}/api/sandbox/channels/${encodeURIComponent(channelId!)}`, {
      method: 'PATCH',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: renamedTitle }),
    });
    assert.equal(patchRes.status, 200, `PATCH /channels/${channelId} expected 200, got ${patchRes.status}`);

    // ── 3. POST a chat message (publishes a chat row) ─────────────────────
    const chatContent = 'roundtrip chat probe';
    const postRes = await fetch(`${RUNTIME_URL}/api/sandbox/channels/${encodeURIComponent(channelId!)}/messages`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: chatContent, clientId: `roundtrip-${Date.now()}` }),
    });
    assert.equal(postRes.status, 201, `POST /messages expected 201 Created, got ${postRes.status}`);

    // Small pause so JetStream + the system-row publish settle before history read. The chat POST
    // returns synchronously after the publish, but `addAgentsToChannel` and similar follow-on
    // system-row publishes are async. 200ms is generous for an in-process read.
    await new Promise((r) => setTimeout(r, 200));

    // ── 4. GET history and inspect the envelopes ──────────────────────────
    const histRes = await fetch(`${RUNTIME_URL}/api/sandbox/channels/${encodeURIComponent(channelId!)}/messages?limit=80`, { headers: auth });
    assert.equal(histRes.status, 200, `GET /messages expected 200, got ${histRes.status}`);
    const histBody = (await histRes.json()) as { data?: { messages?: RawMessage[] } };
    const messages = histBody.data?.messages ?? [];
    assert.ok(messages.length >= 2, `expected at least 2 messages (1 system + 1 chat), got ${messages.length}`);

    const chatRows = messages.filter((m) => m.kind !== 'system');
    const systemRows = messages.filter((m) => m.kind === 'system');

    // ── 5. Chat assertions ────────────────────────────────────────────────
    const chat = chatRows.find((m) => m.content === chatContent);
    assert.ok(chat, `chat row with content "${chatContent}" missing from history`);
    assert.equal(typeof chat!.from, 'string', 'chat row must have string `from`');
    assert.ok(chat!.from!.length > 0, 'chat row `from` must be non-empty');
    assert.ok(Array.isArray(chat!.mentions), 'chat row must have an array `mentions`');

    // ── 6. System assertions — THIS is what `fetchSubjectPage<any>` used to break ──
    assert.ok(systemRows.length >= 2, `expected ≥2 system rows (channel_created + title_changed), got ${systemRows.length}: ${systemRows.map((r) => r.event).join(',')}`);

    const created = systemRows.find((m) => m.event === 'channel_created');
    assert.ok(created, 'channel_created system row missing — diffChannel(null, channel, …) emit did not round-trip');
    assert.equal(typeof created!.actorId, 'string', 'system row must carry actorId');
    assert.equal(created!.from, undefined, 'system row MUST NOT carry a `from` field (it would mislabel the renderer)');
    assert.equal(created!.content, undefined, 'system row MUST NOT carry a `content` field');
    assert.equal(created!.detail?.title, initialTitle, 'channel_created detail.title must match creation title');

    const renamed = systemRows.find((m) => m.event === 'title_changed');
    assert.ok(renamed, 'title_changed system row missing — updateChannel diff did not round-trip');
    assert.equal(renamed!.detail?.title, renamedTitle, 'title_changed detail.title must match new title');
    assert.equal(typeof renamed!.actorId, 'string', 'title_changed must carry actorId');

    // ── 7. JetStream sequence order: system_created < chat < title_changed cannot be asserted
    //     because the renamed title was set AFTER the chat post. Order in history:
    //     channel_created, title_changed, chat — but we already proved each exists; ordering is
    //     covered by the producer test's seq sort logic.
  } finally {
    await cleanup();
  }
});
