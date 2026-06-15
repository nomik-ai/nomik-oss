#!/usr/bin/env node
// CHAT-LEAK migration — one-shot cleanup for the pre-fix global ChannelStore.
//
// The pre-fix ChannelStore was a process-global Map persisted to
// `services/runtime-api/.agent-chat-meta.json`. Groups created before WS-ISO
// PR4 carried no workspaceId, and the gateway's getGroupForCaller admitted
// them to every workspace's listChannels. Concrete evidence at fix time:
// `786d0c91…` saw 8 leaked groups (product, platform, agent, leads, Gmail,
// AWS Ctrl, Papa, "New Collaboration Channel") — all 2026-05-21 fleet seeds
// from the throwaway-fleet era per memory `[[project-ws1-build-status]]`.
//
// Per operator choice during the fix (`docs/qa-reports/post-fix/CHAT-LEAK-validation.md`):
// these are dev cruft, not production data — back the file up and delete.
// Post-fix the store reads/writes from a per-workspace NATS KV bucket
// (CHAT_META) inside each workspace's NATS account, so the file is no longer
// load-bearing and starting fresh is the right move.
//
// Behavior:
//   - Reads the file (no-op if missing).
//   - Renames to `.agent-chat-meta.json.legacy-backup.<ISO>` for audit.
//   - Prints a summary of what was dropped (id / title / member count /
//     createdAt) so the operator has a record before nuking it from the
//     KV layer too (which is automatic since the new store doesn't load it).
//
// Idempotent: re-runs against a missing file print "nothing to migrate".
//
// Usage:
//   node scripts/migrate-leaked-channels.mjs
//
// No PG, no NATS, no env required.

import { existsSync, readFileSync, renameSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const META_FILE = resolve(ROOT, 'services/runtime-api/.agent-chat-meta.json');

if (!existsSync(META_FILE)) {
  console.log(`✅ ${META_FILE} not present — nothing to migrate.`);
  process.exit(0);
}

let raw;
try { raw = readFileSync(META_FILE, 'utf8'); }
catch (err) {
  console.error(`❌ failed to read ${META_FILE}: ${err.message}`);
  process.exit(1);
}

let data;
try { data = JSON.parse(raw); }
catch (err) {
  console.error(`❌ ${META_FILE} is not valid JSON: ${err.message}`);
  console.error('   Renaming to .corrupt-backup so the new store starts clean.');
  const backup = `${META_FILE}.corrupt-backup.${new Date().toISOString().replace(/[:.]/g, '-')}`;
  renameSync(META_FILE, backup);
  console.error(`   → ${backup}`);
  process.exit(1);
}

const groups = Array.isArray(data?.groups) ? data.groups : [];
const aliases = Array.isArray(data?.aliases) ? data.aliases : [];
const unscopedGroups = groups.filter((g) => !g.workspaceId);
const scopedGroups = groups.filter((g) => g.workspaceId);

console.log(`📒 ${META_FILE} contents:`);
console.log(`   groups total:    ${groups.length}`);
console.log(`   groups scoped:   ${scopedGroups.length} (workspaceId set)`);
console.log(`   groups unscoped: ${unscopedGroups.length} (no workspaceId — LEAKED across every workspace pre-fix)`);
console.log(`   aliases:         ${aliases.length}`);

if (unscopedGroups.length > 0) {
  console.log('\n🚨 unscoped groups being discarded:');
  for (const g of unscopedGroups) {
    const members = Array.isArray(g.members) ? g.members.length : 0;
    console.log(`   - id=${g.id?.slice(0, 32) ?? '?'}${g.id && g.id.length > 32 ? '…' : ''}  title=${g.title ?? '?'}  members=${members}  createdAt=${g.createdAt ?? '?'}`);
  }
}

if (scopedGroups.length > 0) {
  console.log('\n📋 scoped groups (their workspace data lives in PG; the JSON copy is now redundant):');
  for (const g of scopedGroups) {
    const members = Array.isArray(g.members) ? g.members.length : 0;
    console.log(`   - id=${g.id?.slice(0, 32) ?? '?'}${g.id && g.id.length > 32 ? '…' : ''}  title=${g.title ?? '?'}  ws=${g.workspaceId?.slice(0, 8) ?? '?'}…  members=${members}`);
  }
}

const backup = `${META_FILE}.legacy-backup.${new Date().toISOString().replace(/[:.]/g, '-')}`;
renameSync(META_FILE, backup);

console.log(`\n✅ moved file to ${backup}`);
console.log('   Next runtime-api boot starts with empty per-workspace CHAT_META buckets.');
console.log('   Re-create groups via workspace-web "New channel" — they\'ll be properly workspace-scoped this time.');
