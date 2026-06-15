#!/usr/bin/env node
//
// shrink-agent-stream-maxbytes — reduce oversized JetStream max_bytes RESERVATIONS
// across every non-archived workspace account, to free the server reservation pool.
//
// WHY — INCIDENT-2026-06-05-NATS-JETSTREAM-RESERVATION-EXHAUSTED
//   Prod NATS reported reserved_storage == max_storage (32 GB) while only ~6 MB of
//   real data exists. Each workspace's streams reserve their max_bytes at creation
//   (AGENT_DLQ 1 GB, AGENT_ACTIVITY 512 MB, AGENT_COST/CONNECTOR_EVENTS/AUTOMATION_FIRINGS
//   256 MB, plus KV buckets). 8 workspaces exhaust the 32 GB pool, so any new stream
//   provisioning fails with "insufficient storage resources available" → durable
//   message writes fail → agent replies stream live then VANISH (never persisted).
//
//   Shrinking max_bytes on existing streams FREES reservation immediately, LOWERS the
//   real ceilings (disk-safe), and needs no NATS restart. The code-side default change
//   (provisionAgentStreams) lands separately.
//
// Mirrors heal-missing-agent-streams.mjs connection pattern (PG → per-ws account seed
// → generateUser → NATS connect → JetStreamManager). Lives under runtime-api/scripts so
// it inherits runtime-api's node_modules (nats + pg + @nomik/platform).
//
// Usage (inside the runtime-api container — env already set):
//   node scripts/shrink-agent-stream-maxbytes.mjs                 # DRY-RUN inventory + plan (default)
//   APPLY=1 node scripts/shrink-agent-stream-maxbytes.mjs         # apply (non-KV streams)
//   APPLY=1 INCLUDE_KV=1 node scripts/shrink-agent-stream-maxbytes.mjs   # also shrink KV_* buckets
//   [APPLY=1] node scripts/shrink-agent-stream-maxbytes.mjs <wsid> ...   # targeted workspaces
//
// SAFETY: only ever SHRINKS, never grows. Skips any stream whose ACTUAL bytes would
// not leave >=20% headroom under the new cap (no truncation risk). Never touches the
// unlimited message streams (AGENT_MESSAGES/INBOX/CHANNELS, max_bytes=-1 — not listed).
//
// Env: NATS_URL (default nats://localhost:4222), SUPERUSER_DATABASE_URL (auth DB).
// Exit: 0 ok, 1 fatal, 2 one-or-more workspaces errored.

import pg from 'pg';
import { connect, credsAuthenticator } from 'nats';
import { generateUser, workspaceScopedUserPermissions, decryptSecret } from '@nomik/platform';

const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
const PG_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';
const APPLY = process.env.APPLY === '1';
const INCLUDE_KV = process.env.INCLUDE_KV === '1';
const MB = 1024 * 1024;

// Per-stream target max_bytes (bytes). Streams not matched here are left untouched.
// Every target is vastly larger than total real usage (~6 MB across ALL streams) and
// the streams keep their max_age + discard:Old, so they self-trim. Message-carrying
// streams (AGENT_MESSAGES/INBOX/CHANNELS) are intentionally absent — they stay -1.
const TARGETS = {
  AGENT_ACTIVITY: 64 * MB,
  AGENT_DLQ: 64 * MB,
  AGENT_COST: 64 * MB,
  CONNECTOR_EVENTS: 64 * MB,
  AUTOMATION_FIRINGS: 64 * MB,
  WORKFLOW_DISPATCH: 64 * MB,
};
const KV_TARGET = 32 * MB; // KV_* buckets, only when INCLUDE_KV=1

function targetFor(name) {
  if (Object.prototype.hasOwnProperty.call(TARGETS, name)) return TARGETS[name];
  if (INCLUDE_KV && name.startsWith('KV_')) return KV_TARGET;
  return null;
}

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
  if (!cipher) throw new Error('SECURITY DEFINER fn returned NULL — archived or missing seed');
  return decryptSecret(cipher, workspaceId);
}

const fmt = (b) => (b < 0 ? 'unlimited' : `${Math.round(b / MB)}MB`);

async function processWorkspace(client, ws) {
  const { id: wsId, name } = ws;
  const seed = await getAccountSeed(client, wsId);
  const user = await generateUser(seed, `shrink-script-${wsId}`, {
    name: `shrink-${wsId.slice(0, 8)}`,
    permissions: workspaceScopedUserPermissions(wsId, { extraPub: ['cost.recorded.>'] }),
  });
  const nc = await connect({
    servers: NATS_URL,
    authenticator: credsAuthenticator(new TextEncoder().encode(user.creds)),
  });
  let reservedBefore = 0;
  let reservedAfter = 0;
  const acts = [];
  try {
    const jsm = await nc.jetstreamManager();
    for await (const s of jsm.streams.list()) {
      const cfg = s.config;
      const cur = cfg.max_bytes; // -1 = unlimited
      const actual = s.state?.bytes ?? 0;
      const curReserve = cur > 0 ? cur : 0;
      reservedBefore += curReserve;
      const tgt = targetFor(cfg.name);
      // Only ever SHRINK a stream that is actively over-reserving (positive max_bytes
      // above target). Unlimited streams (max_bytes=-1) reserve nothing, so capping them
      // would ADD reservation + impose a new ceiling — skip them entirely.
      if (tgt == null || cur <= 0 || cur <= tgt) {
        reservedAfter += curReserve; // untouched
        continue;
      }
      if (actual >= tgt * 0.8) {
        acts.push({ name: cfg.name, cur, tgt, actual, action: 'SKIP(actual-too-large)' });
        reservedAfter += curReserve; // left as-is
        continue;
      }
      reservedAfter += tgt;
      if (APPLY) {
        await jsm.streams.update(cfg.name, { ...cfg, max_bytes: tgt });
        acts.push({ name: cfg.name, cur, tgt, actual, action: 'shrunk' });
      } else {
        acts.push({ name: cfg.name, cur, tgt, actual, action: 'plan' });
      }
    }
  } finally {
    await nc.drain();
  }
  return { wsId, name, acts, reservedBefore, reservedAfter };
}

async function main() {
  const args = process.argv.slice(2);
  const client = new pg.Client({ connectionString: PG_URL });
  await client.connect();
  let exitCode = 0;
  let totBefore = 0;
  let totAfter = 0;
  try {
    const targets = await listTargetWorkspaces(client, args);
    console.log(
      `shrink-agent-stream-maxbytes: ${APPLY ? 'APPLY' : 'DRY-RUN'} · INCLUDE_KV=${INCLUDE_KV ? 1 : 0} · ${targets.length} workspaces\n`,
    );
    for (const ws of targets) {
      try {
        const r = await processWorkspace(client, ws);
        totBefore += r.reservedBefore;
        totAfter += r.reservedAfter;
        console.log(
          `── ${r.wsId.slice(0, 8)} ${(r.name || '').slice(0, 28).padEnd(28)} reserve ${fmt(r.reservedBefore)} → ${fmt(r.reservedAfter)}`,
        );
        for (const a of r.acts) {
          console.log(
            `     ${a.action.padEnd(22)} ${a.name.padEnd(20)} ${fmt(a.cur)} → ${fmt(a.tgt)}  (actual ${(a.actual / MB).toFixed(2)}MB)`,
          );
        }
      } catch (e) {
        exitCode = 2;
        console.error(`✗ ${ws.id.slice(0, 8)} ${(ws.name || '').slice(0, 28).padEnd(28)} ERROR ${e?.message ?? e}`);
      }
    }
    console.log(
      `\nTOTAL reservation across ${targets.length} workspaces: ${fmt(totBefore)} → ${fmt(totAfter)}  (freed ${fmt(totBefore - totAfter)})`,
    );
    console.log(APPLY ? '\nApplied.' : '\nDRY-RUN only — set APPLY=1 to apply.');
  } finally {
    await client.end();
    process.exit(exitCode);
  }
}

main().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});
