#!/usr/bin/env tsx
// Layer A — oraclePrep pure helpers. Locks the ORACLE_PLATFORM_PROMPT byte-identity (cross-
// workspace cache reuse depends on this NEVER changing without an intentional bump) + the
// content invariants the Oracle character's voice depends on + the resolver + the augment shape.
//
// Renamed from engines-oracle-hosted-helpers-test.ts in ORACLE-UNIFICATION P1 (2026-06-03).
// The dedicated oracle-hosted engine wrapper was dissolved 2026-05-31; the helpers live in
// engines/oraclePrep.ts (renamed from oraclePrep.ts in P1).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  ORACLE_PLATFORM_PROMPT,
  resolveOracleConfig,
  oracleAugmentOpts,
} from '../src/engines/oraclePrep';
import { ORACLE_PROMPT_LOCKED_SHA256 } from './_oracle-prompt-lock';

test('ORACLE_PLATFORM_PROMPT: locked SHA-256 — any change INVALIDATES cross-workspace cache', () => {
  const hash = createHash('sha256').update(ORACLE_PLATFORM_PROMPT).digest('hex');
  assert.equal(
    hash,
    ORACLE_PROMPT_LOCKED_SHA256,
    `ORACLE_PLATFORM_PROMPT bytes drifted (sha256=${hash}). Update ORACLE_PROMPT_LOCKED_SHA256 in test/_oracle-prompt-lock.ts and explain why in the commit.`,
  );
});

test('ORACLE_PLATFORM_PROMPT: identifies Nomik + workspace chief-of-staff role', () => {
  assert.match(ORACLE_PLATFORM_PROMPT, /Nomik/);
  assert.match(ORACLE_PLATFORM_PROMPT, /workspace chief-of-staff/);
});

test('ORACLE_PLATFORM_PROMPT: enforces approval gate + suggest_connector pattern', () => {
  assert.match(ORACLE_PLATFORM_PROMPT, /never self-approve/i);
  assert.match(ORACLE_PLATFORM_PROMPT, /connector_suggest/);
  assert.doesNotMatch(ORACLE_PLATFORM_PROMPT, /always[-\s]on/i);
});

test('ORACLE_PLATFORM_PROMPT: declares operator-parity / workspace-admin EXPLICITLY', () => {
  assert.match(ORACLE_PLATFORM_PROMPT, /ARE the workspace admin/);
  assert.match(ORACLE_PLATFORM_PROMPT, /no higher permission tier/);
});

test('ORACLE_PLATFORM_PROMPT: distinguishes "approval gate" (execution) from "tool call" (proposal)', () => {
  assert.match(ORACLE_PLATFORM_PROMPT, /Approval gates protect IRREVERSIBLE acts/);
  assert.match(ORACLE_PLATFORM_PROMPT, /tool call IS the proposal/);
});

test('ORACLE_PLATFORM_PROMPT: anti-hallucination — tool list is authoritative, no invented restrictions', () => {
  assert.match(ORACLE_PLATFORM_PROMPT, /tool list is AUTHORITATIVE/);
  assert.match(ORACLE_PLATFORM_PROMPT, /admit absence plainly/i);
  assert.match(ORACLE_PLATFORM_PROMPT, /NEVER invent permission restrictions/);
});

test('ORACLE_PLATFORM_PROMPT: distinguishes STATIC tools from DYNAMIC connector tools (hot-load lag clause)', () => {
  assert.match(ORACLE_PLATFORM_PROMPT, /STATIC tool/);
  assert.match(ORACLE_PLATFORM_PROMPT, /DYNAMIC connector tools/);
  assert.match(ORACLE_PLATFORM_PROMPT, /binding\.status/);
  assert.match(ORACLE_PLATFORM_PROMPT, /lag/i);
});

// 2026-06-13 — NATIVE PLANES ARE FIRST-CLASS (CR-agent-conflates-calendar-with-connector). The agent
// must reach its built-in planes before a connector / channel / prose workaround.
test('ORACLE_PLATFORM_PROMPT: names the native planes + orders them before a connector/workaround', () => {
  assert.match(ORACLE_PLATFORM_PROMPT, /NATIVE PLANES ARE FIRST-CLASS/);
  assert.match(ORACLE_PLATFORM_PROMPT, /agenda_query/);          // calendar → native, not connector
  assert.match(ORACLE_PLATFORM_PROMPT, /module_manage to propose the suite/); // track-X → suite, not channel
  assert.match(ORACLE_PLATFORM_PROMPT, /OVERRIDE 2 organize-\s*first does NOT apply/s); // install ≠ project channel
  assert.match(ORACLE_PLATFORM_PROMPT, /widget_post IS the\s+deliverable/s); // table → widget, not prose
  assert.match(ORACLE_PLATFORM_PROMPT, /markdown table in your reply does NOT satisfy/s);
  assert.match(ORACLE_PLATFORM_PROMPT, /EXTERNAL connector ONLY when the native plane/);
});

// 2026-06-02 budget raised 7000→8000 (operator call) to seat OVERRIDE 3: BUILD MEANS BUILD
// (the under-action guard — agents were DESCRIBING complex artifacts instead of BUILDING them;
// F25/PROG-2026-06-02). The prompt is the fleet cache PREFIX (0.1× read after first warm), so the
// marginal cost of a load-bearing behavioral rule is small; trimming proven rules to fit an
// arbitrary 7000 was false economy. Still a deliberate gate — accidental drift past 8000 fails.
// 2026-06-02 budget raised 8000→8500 (operator-approved rules, FLEET-AUTONOMY-FINDINGS-AND-ROADMAP
// G1+G2) to seat two load-bearing behavioral blocks: DELEGATE WIDE FAN-OUT (turns on the unused
// Agent sub-agent plane for embarrassingly-parallel work, with an explicit do-NOT-over-delegate
// guard) + RECALL — SEARCH WIDE BEFORE ASKING (memory-empty → channel/board fallback before
// abdicating). Same cache-prefix economics; a genuine header trim was applied first to stay lean.
// 2026-06-03 budget raised 8500→9000 (operator call, connectors-DRAFT coverage probe) to seat the
// OVERRIDE 2 fully-specified-action EXCEPTION + RECALL & GROUND (connector source/destination, draft-to-
// create_draft, no-fabrication) — the prompt-class fixes for 6 connectors findings. NOTE: the gate was
// already RED at 9112 pre-session (a 2026-06-03 OVERRIDE 1 addition blew 8500 with no trim); this session
// TRIMMED redundancy first (9112→8437) THEN added these rules (→8595), so the prompt is LEANER than found
// even at the raised gate. Still a deliberate gate — accidental drift past 9000 fails.
// 2026-06-03 (builtins QA-training ELEVATE) — NET change kept the gate at 9000. Added the RECALL & GROUND
// SCOPE clause (fires for LOOKUP asks only, NOT create/run-it-here verbs — closes my own over-fire regression
// L-recall-ground-overfires-on-local-action-tasks). A DELEGATE "concrete trigger" was briefly added then
// REVERTED: live probe showed async sub-agents return EMPTY output on the fleet engine
// (TL-async-subagents-return-empty-output), so pushing the agent to delegate was a prompt-patch over a broken
// tool — the real fix is the tool. Prompt landed at ~8856. Still a deliberate gate — drift past 9000 fails.
// Gate raised 9000→9400 (2026-06-06): added the DESTRUCTIVE-OP GATE rule to TOOL DISCIPLINE — the
// always-on safety carve-out to "the tool call IS the proposal" (an irreversible act you can run
// YOURSELF, ungated by the platform — Bash rm / file delete — must be surfaced + WAIT, not executed
// first). K-sampled motivation: L-oracle-undergates-destructive-ops — on a non-backstopped Bash-rm
// probe the agent fired the destructive op directly (no platform [approval_required] to save it).
// A safety rule with no tool/skill substitute (the platform can't gate Bash without crippling
// legitimate shell work — the keep/delete judgment is inherently the agent's), so the +~400 bytes
// IS the fix, not a workaround. Prompt landed at 9283. See sessions/2026-06-06-destructive-op-gate.md.
// Gate raised 9400→9900 (2026-06-11): commit a53ba470 ("route project work INTO the channel") grew
// OVERRIDE 2 to 9738 without raising this gate (main was already RED here); the duplicate-pointer fix
// adds a lean +73. Prompt now 9811. See _oracle-prompt-lock.ts bump note.
// Gate raised 9900→10200 (2026-06-12): CONNECT-CARD NARRATION FIX — the shared-base intro now inverts
// the specialist "NEVER call connector_suggest" rule for Nomik + forbids narrating the card / pasting a
// link (the +296 IS the fix: it's what makes Nomik EMIT the connect card instead of describing it).
// Prompt now 10107. See _oracle-prompt-lock.ts bump note.
// Gate raised 10200→11600 (2026-06-13): NATIVE PLANES ARE FIRST-CLASS block — names the built-in
// planes (agenda / records / module_manage / widget_post / cost_query / autonomy_get / killswitch_get /
// goal_hub) and orders "native plane FIRST; external connector ONLY when it genuinely can't serve the
// ask". The +~1286 IS the fix: training probes proved Nomik routes calendar→connector, track-X→channel,
// post-table→prose because the planes were never named in the header (CR-agent-conflates-calendar-with-
// connector). Prompt now 11393. See _oracle-prompt-lock.ts bump note + sessions/2026-06-13.
// Gate raised 11600→12500 (2026-06-14): WORKFLOW BUILD SHAPE — OVERRIDE 2 now carves out a
// FULLY-SPECIFIED BUILD ask (trigger + actions named → BUILD via workflow_propose THIS turn, do NOT
// channel_create/orient first) + OVERRIDE 3 gains the FAN-OUT SHAPE rule ("one trigger → N actions"
// = N DISTINCT typed steps, never one agent_task hiding both in its prompt). The fix for the scored
// T-oracle-builds-a-multistep-workflow failure: Run 2 burned its whole turn on channel_create +
// orientation and TIMED OUT before workflow_propose (the OVERRIDE-2/OVERRIDE-3 conflict), and the
// passing runs collapsed the email+board-task fan-out into a single opaque agent_task (the C2 shape
// hazard). A ~70-byte trim of redundant OVERRIDE 2 channel-pointer prose was applied first; the
// remaining +~740 IS the fix (two load-bearing behavioral blocks). Same fleet cache-prefix economics
// (0.1× read after warm). Prompt now ~12337. See KN-oracle-workflow-build-shape-fanout-vs-organize-first.
// Gate raised 12500→12900 (2026-06-14): ACT-ON-PUSH-BACK — OVERRIDE 2's pause clause is split so
// connector_suggest / request_agent are named as PROPOSALS (the card IS the "needs your go", emit it WITH
// the plan, never withhold to ask first); the WAIT now applies only to EXECUTING something irreversible; and
// a PUSH-BACK clause forces act-on-defaults when the operator says "check it yourself" / "just do it" / "you
// decide" / "go ahead" (do NOT re-ask). The +~420 IS the fix for the reproduced T-team-hire-act-on-pushback-
// not-reask finding: the live + probe traces showed Nomik citing OVERRIDE 2 to PAUSE-and-re-ask after an
// explicit push-back, taking ZERO reversible action. Prompt now ~12757. See _oracle-prompt-lock.ts bump note.
test('ORACLE_PLATFORM_PROMPT: stays under 12.9 KB (every token costs across the fleet)', () => {
  assert.ok(
    ORACLE_PLATFORM_PROMPT.length < 12900,
    `ORACLE_PLATFORM_PROMPT is ${ORACLE_PLATFORM_PROMPT.length} bytes; budget is 12900. Trim.`,
  );
});

// ── resolveOracleConfig: env-driven engine + provider selection ───────────────

test('resolveOracleConfig: defaults to claude + anthropic when no env vars set', (t) => {
  const prior = snapshotEnv();
  clearAllNomikEnv();
  try {
    const cfg = resolveOracleConfig();
    assert.equal(cfg.engine, 'claude');
    // No KEY env present → undefined (the caller throws at oracleAugmentOpts).
    assert.equal(cfg.apiKey, undefined);
    assert.equal(cfg.baseURL, undefined);
    // Hardcoded last-resort fallback for the claude engine.
    assert.equal(cfg.model, 'claude-haiku-4-5-20251001');
  } finally { restoreEnv(prior); }
});

test('resolveOracleConfig: claude + deepseek subselector picks the deepseek key + baseURL', (t) => {
  const prior = snapshotEnv();
  clearAllNomikEnv();
  process.env.NOMIK_ORACLE_ENGINE = 'claude';
  process.env.NOMIK_ORACLE_PROVIDER = 'deepseek';
  process.env.NOMIK_ORACLE_DEEPSEEK_KEY = 'sk-deepseek-test';
  process.env.NOMIK_ORACLE_DEEPSEEK_BASE_URL = 'https://api.deepseek.com/anthropic';
  process.env.NOMIK_ORACLE_DEEPSEEK_MODEL = 'deepseek-v4-flash';
  try {
    const cfg = resolveOracleConfig();
    assert.equal(cfg.engine, 'claude');
    assert.equal(cfg.apiKey, 'sk-deepseek-test');
    assert.equal(cfg.baseURL, 'https://api.deepseek.com/anthropic');
    assert.equal(cfg.model, 'deepseek-v4-flash');
  } finally { restoreEnv(prior); }
});

test('resolveOracleConfig: gemini engine reads NOMIK_ORACLE_GEMINI_* directly', (t) => {
  const prior = snapshotEnv();
  clearAllNomikEnv();
  process.env.NOMIK_ORACLE_ENGINE = 'gemini';
  process.env.NOMIK_ORACLE_GEMINI_KEY = 'AIza-test';
  process.env.NOMIK_ORACLE_GEMINI_MODEL = 'gemini-3-pro';
  try {
    const cfg = resolveOracleConfig();
    assert.equal(cfg.engine, 'gemini');
    assert.equal(cfg.apiKey, 'AIza-test');
    assert.equal(cfg.model, 'gemini-3-pro');
  } finally { restoreEnv(prior); }
});

test('resolveOracleConfig: unknown engine name falls back to claude (loud-fail is for oracleAugmentOpts)', (t) => {
  const prior = snapshotEnv();
  clearAllNomikEnv();
  process.env.NOMIK_ORACLE_ENGINE = 'made-up-engine';
  try {
    const cfg = resolveOracleConfig();
    assert.equal(cfg.engine, 'claude');
  } finally { restoreEnv(prior); }
});

// ── oracleAugmentOpts: prompt prepend + tier + creds injection ────────────────

// ORACLE-UNIFICATION P0 (2026-06-03 — docs/specs/ORACLE-UNIFICATION.md §5 P0): the
// ORACLE_PLATFORM_PROMPT prepend MOVED out of oracleAugmentOpts up into
// `persona.renderSharedBase(agentKind='oracle')`. oracleAugmentOpts no longer touches
// systemBase or systemPrompt — they arrive already-augmented from agent-worker. The
// byte-identical assembly is gated by test:oracle-prompt-assembly-byte-identical.
test('oracleAugmentOpts: does NOT touch systemBase / systemPrompt (prepend moved to persona.renderSharedBase post P0)', () => {
  const out = oracleAugmentOpts(
    { systemPrompt: 'SHARED\n\nAGENT-PERSONA', systemBase: 'SHARED' },
    { engine: 'claude', apiKey: 'k', baseURL: undefined, model: 'claude-haiku-4-5-20251001' },
  );
  assert.equal(out.systemBase, 'SHARED', 'oracleAugmentOpts must pass systemBase through unchanged');
  assert.equal(out.systemPrompt, 'SHARED\n\nAGENT-PERSONA', 'oracleAugmentOpts must pass systemPrompt through unchanged');
  assert.ok(!out.systemBase!.startsWith(ORACLE_PLATFORM_PROMPT), 'oracleAugmentOpts must NOT prepend ORACLE_PLATFORM_PROMPT (that is persona.renderSharedBase("oracle") now)');
});

test('oracleAugmentOpts: forces kind=oracle + injects model/apiKey/baseURL from config', () => {
  const out = oracleAugmentOpts(
    { systemPrompt: 'p', kind: 'specialist' as const },
    { engine: 'claude', apiKey: 'k1', baseURL: 'https://compat', model: 'override-model' },
  );
  assert.equal(out.kind, 'oracle');
  assert.equal(out.apiKey, 'k1');
  assert.equal(out.baseURL, 'https://compat');
  assert.equal(out.model, 'override-model');
});

test('oracleAugmentOpts: throws when the resolved engine has no KEY (loud-fail)', () => {
  assert.throws(
    () => oracleAugmentOpts(
      { systemPrompt: 'p' },
      { engine: 'gemini', apiKey: undefined, baseURL: undefined, model: 'gemini-3-flash' },
    ),
    /NOMIK_ORACLE_GEMINI_KEY is required/,
  );
});

test('oracleAugmentOpts: forces serverTools=false when claude points at a compat baseURL (DeepSeek)', () => {
  // Live-verified 2026-05-31: DeepSeek's Anthropic-format compat endpoint 400s on
  // tools with `type: 'web_fetch_20260309'` / `'web_search_20260209'`. The compat
  // layer doesn't implement Anthropic's hosted server tools, so we must omit them.
  const out = oracleAugmentOpts(
    { systemPrompt: 'p', serverTools: true },
    { engine: 'claude', apiKey: 'k', baseURL: 'https://api.deepseek.com/anthropic', model: 'deepseek-v4-flash' },
  );
  assert.equal(out.serverTools, false, 'serverTools must be FORCED off when claude has a non-empty baseURL');
});

test('oracleAugmentOpts: leaves serverTools alone when claude is on Anthropic native (no baseURL)', () => {
  const out = oracleAugmentOpts(
    { systemPrompt: 'p', serverTools: true },
    { engine: 'claude', apiKey: 'k', baseURL: undefined, model: 'claude-haiku-4-5-20251001' },
  );
  assert.equal(out.serverTools, true, 'native Anthropic supports web_search + web_fetch — keep the caller default');
});

test('oracleAugmentOpts: leaves serverTools alone for gemini (Gemini grounding works regardless)', () => {
  const out = oracleAugmentOpts(
    { systemPrompt: 'p', serverTools: true },
    { engine: 'gemini', apiKey: 'k', baseURL: undefined, model: 'gemini-3.5-flash' },
  );
  assert.equal(out.serverTools, true, 'gemini grounding speaks its native shape — keep the caller default');
});

// ── helpers ───────────────────────────────────────────────────────────────────
function snapshotEnv(): Record<string, string | undefined> {
  const keys = Object.keys(process.env).filter((k) => k.startsWith('NOMIK_ORACLE_') || k === 'ORACLE_MODEL_DEFAULT');
  const snap: Record<string, string | undefined> = {};
  for (const k of keys) snap[k] = process.env[k];
  return snap;
}
function clearAllNomikEnv(): void {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('NOMIK_ORACLE_') || k === 'ORACLE_MODEL_DEFAULT') delete process.env[k];
  }
}
function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('NOMIK_ORACLE_') || k === 'ORACLE_MODEL_DEFAULT') delete process.env[k];
  }
  for (const [k, v] of Object.entries(snap)) {
    if (v !== undefined) process.env[k] = v;
  }
}
