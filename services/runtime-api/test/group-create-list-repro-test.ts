#!/usr/bin/env tsx
// Bug repro — `POST /api/sandbox/channels` returns 201 with a `grp.<uuid>`
// channel id, but the very next `GET /api/sandbox/channels` (same workspace)
// does NOT contain the just-created group.
//
// Observed in the workspace-web sidebar — the FE renders what listChannels
// returns, and the new group never appears. Direct DB/NATS inspection
// confirmed zero `kind: 'group'` rows exist across any workspace despite
// repeated successful 201s.
//
// This test reproduces it end-to-end against the live local services. It
// FAILS today and should PASS once the persistence/scoping bug is fixed.
//
// PREREQS (mirrors test:e2e in the same file):
//   • accounts-api running     (default :3101)
//   • workspaces-api running   (default :3103)
//   • runtime-api running      (default :3104)
//   • admin@agentworkspace.dev / Admin123!Pass seeded (services/accounts-api
//     seed.ts) AND owner of at least one workspace
//
// Run:
//   pnpm --filter @agentworkspace/runtime-api run test:group-create-repro

import { test } from 'node:test'
import assert from 'node:assert/strict'

const ACCOUNTS_URL = process.env.ACCOUNTS_URL ?? 'http://localhost:3101'
const WORKSPACES_URL = process.env.WORKSPACES_URL ?? 'http://localhost:3103'
const RUNTIME_URL = process.env.RUNTIME_URL ?? 'http://localhost:3104'

const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? 'admin@agentworkspace.dev'
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'Admin123!Pass'

interface ChannelLike { id: string; kind: string; title?: string }

async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${ACCOUNTS_URL}/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  assert.equal(
    res.status, 200,
    `login failed: ${res.status} ${JSON.stringify(body).slice(0, 300)}`,
  )
  const tokens = (body.data as { tokens?: { accessToken?: string } } | undefined)?.tokens
  assert.ok(tokens?.accessToken, 'login response missing data.tokens.accessToken')
  return tokens.accessToken
}

async function firstOwnedWorkspaceId(token: string): Promise<string> {
  // Env override — useful when workspaces-api isn't reachable or you want
  // to pin a specific workspace.
  if (process.env.WORKSPACE_ID) return process.env.WORKSPACE_ID
  const res = await fetch(`${WORKSPACES_URL}/v1/workspaces`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(res.status, 200, `list workspaces failed: ${res.status} (or set WORKSPACE_ID env)`)
  const body = (await res.json()) as { data?: { workspaces?: Array<{ id: string }> } }
  const wsId = body.data?.workspaces?.[0]?.id
  assert.ok(wsId, `admin user has no workspaces — seed/setup-issue`)
  return wsId
}

test('createGroup persists and listChannels surfaces the new group (workspace-scoped roundtrip)', async () => {
  const token = await login(ADMIN_EMAIL, ADMIN_PASSWORD)
  const wsId = await firstOwnedWorkspaceId(token)

  const auth = {
    Authorization: `Bearer ${token}`,
    'X-Workspace-Id': wsId,
  } as Record<string, string>

  // ── CREATE ──────────────────────────────────────────────────────────────
  const title = `repro-${Date.now()}`
  const createRes = await fetch(`${RUNTIME_URL}/api/sandbox/channels`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, memberIds: [] }),
  })
  const createBody = (await createRes.json().catch(() => ({}))) as Record<string, unknown>
  assert.equal(
    createRes.status, 201,
    `POST /channels expected 201, got ${createRes.status}: ${JSON.stringify(createBody).slice(0, 400)}`,
  )
  const created = (createBody.data as { channel?: ChannelLike } | undefined)?.channel
  assert.ok(created?.id, `POST response missing data.channel.id: ${JSON.stringify(createBody).slice(0, 400)}`)
  assert.ok(
    created.id.startsWith('grp.'),
    `created channel id should start with "grp.", got: ${created.id}`,
  )
  assert.equal(created.kind, 'group', `created channel.kind should be 'group', got: ${created.kind}`)

  // ── LIST + ASSERT THE NEW GROUP IS THERE ────────────────────────────────
  // (Same auth + X-Workspace-Id as the POST — same operator context.)
  const listRes = await fetch(`${RUNTIME_URL}/api/sandbox/channels`, { headers: auth })
  assert.equal(listRes.status, 200, `GET /channels expected 200, got ${listRes.status}`)
  const listBody = (await listRes.json()) as { data?: { channels?: ChannelLike[] } }
  const channels = listBody.data?.channels ?? []
  const found = channels.find((c) => c.id === created.id)

  // Best-effort cleanup AFTER the assertion read, BEFORE the assert fails so
  // a flake doesn't leave orphans if persistence ever starts to work mid-run.
  try {
    await fetch(`${RUNTIME_URL}/api/sandbox/channels/${encodeURIComponent(created.id)}`, {
      method: 'DELETE',
      headers: auth,
    })
  } catch { /* swallow — not load-bearing for the repro */ }

  assert.ok(
    found,
    `BUG: created group ${created.id} (title="${title}") should appear in GET /channels for the same workspace (${wsId}), ` +
    `but the list has ${channels.length} channels with NO group matching the new id. ` +
    `kinds returned: ${channels.map((c) => c.kind).join(',') || '(none)'}.`,
  )
})
