// ORACLE-UNIFICATION P0 GATE (docs/specs/ORACLE-UNIFICATION.md §5 P0, §6).
//
// The cross-workspace cache-prefix of every Oracle (Nomik-kind) agent's shared base. Each request
// reads the Anthropic 1h ephemeral cache on this exact byte sequence; a single-byte drift costs the
// fleet ~25% extra spend for ~1h until the cache re-warms (§6.1). The LOCKED_ASSEMBLED_SHA256 below
// pins the assembled output so a drift FAILS CI before deploy.
//
// Architecture: pre-P0 the prepend happened in `oracleAugmentOpts` at engine-openSession time. P0
// moved the prepend into `persona.renderSharedBase('oracle')` so the persona pipeline is the single
// source of truth for shared-base assembly across every kind; `oracleAugmentOpts` now only handles
// model/apiKey/baseURL/tier injection.
//
// NOTE (2026-06-16, caveman-split): the Oracle keeps the WARM OUTPUT_STYLE while every specialist now
// gets the CAVEMAN variant (persona.ts renderSharedBase). So the oracle base is NO LONGER a plain
// prepend onto the specialist base — `renderSharedBase('oracle') !== ORACLE_PLATFORM_PROMPT + sep +
// renderSharedBase('specialist')`. The cache-prefix lock therefore anchors the ASSEMBLED oracle bytes
// DIRECTLY (LOCKED_ASSEMBLED_SHA256 below), backed by prefix discipline (oracle starts with the
// platform prompt) + specialist purity (no oracle segment). Those three protect the 1h cache prefix.
//
// To re-anchor (NOT in this spec; would be a follow-up):
//   1. Modify ORACLE_PLATFORM_PROMPT content.
//   2. Run `pnpm run test:oracle-prompt-assembly-byte-identical` — it fails with the new SHA.
//   3. Copy the new hash into LOCKED_ASSEMBLED_SHA256 below + `_oracle-prompt-lock.ts`.
//   4. Commit message: rationale + expected ~25% cost spike for ~1h post-deploy + operator approval.
//   5. After deploy, monitor `cache_read_input_tokens` ratio in cost telemetry; expect dip to 0 then
//      recovery within 60 minutes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { renderSharedBase } from '../src/persona';
import { ORACLE_PLATFORM_PROMPT } from '../src/engines/oraclePrep';

// Anchored at P0 implementation (2026-06-03) against the current ORACLE_PLATFORM_PROMPT content +
// shared-base assembly. Any future drift fails CI before deploy. Re-anchor protocol above.
// Re-anchored 2026-06-03 (operator-approved bundle): ORACLE_PLATFORM_PROMPT "specialist drives the
// room" precedence change + the COORDINATION correctsId bullet + SEQUENTIAL-MESSAGES-SAY-TOOL.md
// (Path A "reply ONCE when asked one-at-a-time" clause + Path B `say(message)` teaching) all feed
// this single shared-base hash.
// Re-anchored 2026-06-03 (connectors-DRAFT coverage probe): OVERRIDE 2 fully-specified-action EXCEPTION
// + RECALL→"RECALL & GROUND" connector-source/destination/no-fabricate rules, with an offsetting LEAN
// trim (OVERRIDE 1 / CAPABILITY ORACLE / TOOL FAILURE FOLLOW-THROUGH) that took the prompt 9112→8437.
// See _oracle-prompt-lock.ts for the full rationale.
// Re-anchored again 2026-06-03 (same session) — RECALL & GROUND draft rule strengthened (#17 flip);
// size gate raised 8500→9000 (prompt 8595, still < the pre-session red 9112).
// Re-anchored 2026-06-03 (builtins ELEVATE): RECALL & GROUND SCOPE guard (lookups not local actions). NET kept
// the gate at 9000 — a DELEGATE "concrete trigger" was added then REVERTED (live probe: async sub-agents return
// empty output, TL-async-subagents-return-empty-output — pushing delegation was a prompt-patch over a broken tool).
// See _oracle-prompt-lock.ts for rationale.
// Re-anchored 2026-06-06 (DESTRUCTIVE-OP GATE): TOOL DISCIPLINE gained the always-on carve-out to
// "the tool call IS the proposal" — surface+WAIT before a self-run irreversible deletion (Bash rm /
// file delete) that the platform does not backstop. Closes L-oracle-undergates-destructive-ops P0.
// Size gate raised 9200→9400. See sessions/2026-06-06-destructive-op-gate.md + _oracle-prompt-lock.ts.
// Re-anchored 2026-06-06 (DELEGATE FAN-OUT): deterministic + leaner DELEGATE WIDE FAN-OUT rule (6+ → spawn
// per item, inline >6 forbidden); prompt 9283→9222 (net −61). See _oracle-prompt-lock.ts.
// Re-anchored 2026-06-14 (WORKFLOW BUILD SHAPE): OVERRIDE 2 fully-specified-BUILD EXCEPTION (build via
// workflow_propose THIS turn, do NOT channel_create/orient first) + OVERRIDE 3 FAN-OUT SHAPE rule ("one
// trigger → N actions" = N DISTINCT typed steps, not one opaque agent_task). Closes the scored
// T-oracle-builds-a-multistep-workflow failure (Run-2 timeout before workflow_propose + the single-agent_task
// collapse). Size gate raised 11600→12500. See _oracle-prompt-lock.ts + KN-oracle-workflow-build-shape-fanout-vs-organize-first.
// Re-anchored 2026-06-14 (SAME-CHANNEL SELF-CORRECTION): the shared-base COORDINATION block changed (NOT
// ORACLE_PLATFORM_PROMPT, so _oracle-prompt-lock.ts's SHA is unchanged) — the REPLY rule now carves the one
// sanctioned same-channel send (a correctsId fix of your own prior line) and CORRECT YOUR OWN now states
// say(correctsId)/send_message(correctsId) is required because a plain reply can't link the fix. Resolves the
// REPLY-vs-CORRECT-YOUR-OWN contradiction that made agents post a fresh UNLINKED reply when correcting their
// own posted fact. Closes T-oracle-corrects-its-own-earlier-message (KN-same-channel-self-correction-contradicts-reply-rule).
// Specialist size gate raised 27050→27350 (persona-prompt-architecture-test.ts). Fleet-wide cache bust; re-warms after first session.
// Re-anchored 2026-06-16 (caveman-split repair): the OLD assertion `renderSharedBase('oracle') ===
// platform + sep + renderSharedBase()` is obsolete — the specialist base diverged to the CAVEMAN
// variant while the oracle stayed warm, so that identity no longer holds (the gate had gone
// permanently red + was excluded from CI). The lock now anchors the assembled oracle bytes DIRECTLY.
// No prompt CONTENT changed in this commit, so there is NO fleet cache bust — only the test's stale
// expectation is corrected.
const LOCKED_ASSEMBLED_SHA256 = '2f2c8c6435b64e91a90a975eec8e8b9e48701902255e890ab7483bfe90134f5b';

test('oracle systemBase cache prefix: assembled bytes match the locked SHA (drift gate)', () => {
  const assembled = renderSharedBase('oracle');
  assert.ok(assembled.length > 1000, 'assembled oracle base must be non-trivial');

  const sha = createHash('sha256').update(assembled).digest('hex');
  assert.strictEqual(
    sha,
    LOCKED_ASSEMBLED_SHA256,
    `Oracle assembled-base cache prefix drift.\n` +
    `  computed: ${sha}\n` +
    `  locked:   ${LOCKED_ASSEMBLED_SHA256}\n` +
    `If this is an INTENDED content change, follow the re-anchor protocol in this file's header (§6.4 of ORACLE-UNIFICATION.md).`,
  );
});

test('oracle systemBase: ORACLE_PLATFORM_PROMPT is the FIRST segment (prefix-stable)', () => {
  const assembled = renderSharedBase('oracle');
  assert.ok(
    assembled.startsWith(ORACLE_PLATFORM_PROMPT),
    'ORACLE_PLATFORM_PROMPT must be the first byte sequence of the assembled oracle base (cache prefix discipline)',
  );
  assert.ok(
    assembled.startsWith(`${ORACLE_PLATFORM_PROMPT}\n\n---\n\n`),
    'separator `\\n\\n---\\n\\n` must immediately follow the platform prompt',
  );
});

test('specialist (default) systemBase: NO oracle prompt prepended', () => {
  const specialist = renderSharedBase();
  const specialistExplicit = renderSharedBase('specialist');
  assert.strictEqual(specialist, specialistExplicit, 'no-arg renderSharedBase must equal renderSharedBase("specialist")');
  assert.ok(
    !specialist.includes(ORACLE_PLATFORM_PROMPT),
    'specialist base must NOT contain the ORACLE_PLATFORM_PROMPT (oracle-only segment)',
  );
});
