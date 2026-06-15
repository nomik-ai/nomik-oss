#!/usr/bin/env node
//
// heal-missing-agent-streams — idempotently ensure every non-archived workspace's
// NATS account has the 5 AGENT_* JetStream streams (AGENT_MESSAGES, AGENT_INBOX,
// AGENT_CHANNELS, AGENT_ACTIVITY, AGENT_COST).
//
// WHY THIS EXISTS — INCIDENT-2026-05-29-SANDBOX-RESTART-LOOP-MISSING-NATS-STREAMS.md
//   NatsAgentMessagingGateway.ts:545-561 provisions these 5 streams via five
//   sequential `jsm.streams.add(...).catch(() => {})` calls. Each catch silently
//   eats any error — including transient JetStream-not-ready races during fresh
//   account init. Workspaces whose stream-adds throw mid-sequence end up with a
//   partial AGENT_* set, and their sandboxes restart-loop forever with
//   `WORKER_FATAL NatsError: stream not found`. This script heals existing
//   damage. The code-side fix (idempotentStreamAdd that surfaces non-10058
//   errors) lands separately.
//
// Usage (from repo root):
//   pnpm --filter @agentworkspace/runtime-api exec node scripts/heal-missing-agent-streams.mjs               # all non-archived
//   pnpm --filter @agentworkspace/runtime-api exec node scripts/heal-missing-agent-streams.mjs <wsid> ...    # targeted
//   DRY_RUN=1 pnpm --filter @agentworkspace/runtime-api exec node scripts/heal-missing-agent-streams.mjs     # inventory only
//
// Lives under services/runtime-api/scripts/ so it inherits runtime-api's
// node_modules (nats + pg + @nomik/platform). The 5-stream contract it heals
// is owned by runtime-api's NatsAgentMessagingGateway (the failure surface).
//
// Env:
//   NATS_URL  default nats://localhost:4222
//   SUPERUSER_DATABASE_URL  default postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth
//
// Exit codes: 0 ok, 1 fatal, 2 one-or-more workspaces partial/failed.

import pg from 'pg';
import { connect, credsAuthenticator } from 'nats';
import {
  generateUser,
  workspaceScopedUserPermissions,
  decryptSecret,
} from '@nomik/platform';

const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
const PG_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';
const DRY_RUN = process.env.DRY_RUN === '1';

// MIRROR of NatsAgentMessagingGateway.ts:545-561 — keep in sync if that file changes.
// The subjects + storage + caps MUST match exactly so the gateway's own subsequent
// idempotent adds become no-ops (err_code 10058 stream-name-in-use).
const EXPECTED_STREAMS = [
  { name: 'AGENT_MESSAGES', subjects: ['t.*.agents.dm.>'],      storage: 'file' },
  { name: 'AGENT_INBOX',    subjects: ['t.*.agents.inbox.>'],   storage: 'file' },
  { name: 'AGENT_CHANNELS', subjects: ['t.*.agents.channel.>'], storage: 'file' },
  {
    name: 'AGENT_ACTIVITY', subjects: ['t.*.agents.activity.>'],
    storage: 'file',
    max_age: 7 * 24 * 60 * 60 * 1_000_000_000,
    max_bytes: 512 * 1024 * 1024,
    discard: 'old',
  },
  {
    name: 'AGENT_COST', subjects: ['cost.recorded.>'],
    storage: 'file',
    max_age: 30 * 24 * 60 * 60 * 1_000_000_000,
    max_bytes: 256 * 1024 * 1024,
    discard: 'old',
  },
];

const EXPECTED_NAMES = new Set(EXPECTED_STREAMS.map((s) => s.name));

async function listTargetWorkspaces(client, explicitIds) {
  if (explicitIds.length > 0) {
    const r = await client.query(
      `SELECT id::text AS id, name FROM workspace.workspaces
       WHERE id = ANY($1::uuid[]) AND NOT is_archived AND nats_account_seed_ciphertext IS NOT NULL
       ORDER BY created_at`,
      [explicitIds],
    );
    return r.rows;
  }
  const r = await client.query(
    `SELECT id::text AS id, name FROM workspace.workspaces
     WHERE NOT is_archived AND nats_account_seed_ciphertext IS NOT NULL
     ORDER BY created_at`,
  );
  return r.rows;
}

async function getAccountSeed(client, workspaceId) {
  const r = await client.query(
    `SELECT workspace.nats_account_seed_cipher_by_workspace($1) AS cipher`,
    [workspaceId],
  );
  const cipher = r.rows[0]?.cipher;
  if (!cipher) throw new Error(`SECURITY DEFINER fn returned NULL — workspace may be archived or missing seed`);
  return decryptSecret(cipher, workspaceId);
}

async function healWorkspace(client, ws) {
  const { id: wsId, name } = ws;
  const seed = await getAccountSeed(client, wsId);
  const user = await generateUser(seed, `heal-script-${wsId}`, {
    name: `heal-${wsId.slice(0, 8)}`,
    permissions: workspaceScopedUserPermissions(wsId, { extraPub: ['cost.recorded.>'] }),
  });
  const nc = await connect({
    servers: NATS_URL,
    authenticator: credsAuthenticator(new TextEncoder().encode(user.creds)),
  });
  try {
    const jsm = await nc.jetstreamManager();
    const existing = new Set();
    for await (const s of jsm.streams.list()) existing.add(s.config.name);
    const missing = EXPECTED_STREAMS.filter((s) => !existing.has(s.name));
    const presentAgent = [...existing].filter((n) => EXPECTED_NAMES.has(n));
    if (missing.length === 0) {
      return { wsId, name, status: 'ok', existing_agent: presentAgent, added: [] };
    }
    if (DRY_RUN) {
      return { wsId, name, status: 'dry-run', existing_agent: presentAgent, would_add: missing.map((m) => m.name) };
    }
    const added = [];
    const failed = [];
    for (const def of missing) {
      try {
        await jsm.streams.add(def);
        added.push(def.name);
      } catch (e) {
        if (e?.api_error?.err_code === 10058) {
          added.push(def.name + ' (already-exists)');
        } else {
          failed.push({ name: def.name, err: e?.message ?? String(e) });
        }
      }
    }
    return { wsId, name, status: failed.length ? 'partial' : 'healed', existing_agent: presentAgent, added, failed };
  } finally {
    await nc.drain();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const client = new pg.Client({ connectionString: PG_URL });
  await client.connect();
  let exitCode = 0;
  try {
    const targets = await listTargetWorkspaces(client, args);
    console.log(`heal-missing-agent-streams: ${DRY_RUN ? 'DRY_RUN' : 'apply'} · ${targets.length} workspaces`);
    console.log('legend: ✓ ok · + healed · ! partial · ? dry-run · ✗ fatal\n');
    const results = [];
    for (const ws of targets) {
      try {
        const r = await healWorkspace(client, ws);
        results.push(r);
        const sigil = { ok: '✓', healed: '+', partial: '!', 'dry-run': '?' }[r.status] ?? '?';
        const summary =
          r.status === 'ok'
            ? `present=${r.existing_agent.length}/5`
            : r.status === 'dry-run'
            ? `would_add=${r.would_add.join(',')}`
            : `added=${r.added.join(',') || 'none'}${r.failed?.length ? ' FAILED=' + JSON.stringify(r.failed) : ''}`;
        console.log(`${sigil} ${r.wsId.slice(0, 8)} ${(r.name || '').padEnd(28).slice(0, 28)} ${r.status.padEnd(8)} ${summary}`);
        if (r.status === 'partial') exitCode = 2;
      } catch (e) {
        console.error(`✗ ${ws.id.slice(0, 8)} ${(ws.name || '').padEnd(28).slice(0, 28)} fatal    ${e?.message ?? e}`);
        exitCode = 2;
      }
    }
    const ok = results.filter((r) => r.status === 'ok').length;
    const healed = results.filter((r) => r.status === 'healed').length;
    const partial = results.filter((r) => r.status === 'partial').length;
    const dry = results.filter((r) => r.status === 'dry-run').length;
    console.log(`\nsummary: ${ok} already-ok · ${healed} healed · ${partial} partial · ${dry} dry-run · ${results.length} total`);
  } finally {
    await client.end();
    process.exit(exitCode);
  }
}

main().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});
