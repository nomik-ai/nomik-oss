#!/usr/bin/env tsx
// Layer A — test:oracle-prompt-stable. ORACLE_PLATFORM_PROMPT is the cross-workspace cache PREFIX
// (D58): every Oracle session prepends it at 1h cache TTL, so the whole fleet pays only the
// cache-read rate (0.1×) for it after the first session. Any byte change busts that fleet-wide
// cache. This gate makes a change DELIBERATE: edit the prompt → run this test → paste the new hash
// here → explain WHY in the commit. An accidental drift fails CI.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ORACLE_PLATFORM_PROMPT } from '../src/engines/oraclePrep';
import { ORACLE_PROMPT_LOCKED_SHA256 } from './_oracle-prompt-lock';

// To change the prompt: update ORACLE_PLATFORM_PROMPT, run `pnpm run test:oracle-prompt-stable`,
// copy the "actual" hash from the failure into LOCKED_SHA256, and note the rationale in the commit.
// 2026-05-26 bump (ORACLE_AGENT-AS-ORACLE): added CAPABILITY ORACLE paragraph (D-WARD-1) + switched to
// underscored tool names + added list_connector_catalog / agent_describe / workflow_list.
// 2026-05-26 bump (approval-execution fix): rewrote DYNAMIC-connector-tools rule to teach
// tool_search + CALL when binding is active.
// 2026-05-27 bump (hire double-ask fix): oracle outcome-3 routes missing role to request_agent
// DIRECTLY (it IS the operator hire-approval) instead of generic request_approval pre-ask.
// 2026-05-27 bump (D-PROMPT-2 de-dup): removed ERROR CODES + connector-credentials + pragmatic
// paragraphs (now in shared base via renderSharedBase). Nomik prompt ~1,036 → ~713 tokens.
// 2026-05-29 bump (INCIDENT-ORACLE_AGENT-PERSONA-EAGER-DRIFT, Layer-2 fix): FORBIDDEN permission-asking
// + DEFERRED tool-search instruction + oracle protocol applies to ANY caller (operator + agents).
// 2026-05-30 bump (operator-rules round 1): SPEAK FREELY + ORGANIZE FIRST sections (chief-of-staff
// role); v2 patch (post-QA session) strengthened ORGANIZE FIRST for short/fuzzy asks + added
// CURRENT MODEL CATALOG section.
//
// 2026-05-30 STRUCTURAL CLEANUP: collapsed 12 accumulated chunks into 6 ordered sections:
//   1. HEADER + identity
//   2. shared-base pointer (one line, no restating)
//   3. TOOL DISCIPLINE (combined the 3 tool-related paragraphs)
//   4. OVERRIDE 1: SPEAK FREELY (vs <speak_or_stay_silent>)
//   5. OVERRIDE 2: ORGANIZE FIRST (vs "Ask before assuming") — short/fuzzy-asks clause folded in,
//      scaffolding-seed (board_task_create + connector_suggest + request_agent) inline
//   6. CAPABILITY ORACLE (D-WARD-1) + footer
// Drops: CURRENT MODEL CATALOG (belongs in code, not prose — the G stays open). Drops the
// "steward of that topology" line (was decorative). Drops the "EVEN SHORT OR FUZZY ASKS TRIGGER"
// addendum (folded into the main rule). Final size ~500 tokens (down from ~1000 with v2).
// Fleet-wide cache bust; re-warms after first Oracle session.
//
// 2026-05-30 bump: add MODEL CATALOG section (claude-sonnet-4-6 + claude-haiku-4-5-20251001
// string-locked). Closes oracle-probe scenario-5 (model-catalog-recall) — Nomik was citing
// stale slugs (claude-sonnet-4-5 / claude-haiku-3-5) from training-data memory.
//
// 2026-05-30 bump 2: tighten SPEAK FREELY override — add CRUCIAL clarifier that "value to add"
// must be IN-TOPIC with the message. Closes oracle-probe scenario-4 (silence-when-nothing) —
// Nomik was pivoting from "Lunch was good 🌮" to "approve the ContentWriter hire" (using
// pending board work as the justification to speak). Pending work waits for its own thread.
//
// 2026-05-30 bump 3 (AGENT-TOOL-PLANE.md Phase 2): familiarity-first tool renames —
//   board_add_task → board_task_create, board_update_task → board_task_update,
//   board_list_tasks → board_task_list, board_get_task → board_task_get,
//   board_claim_task → board_task_claim, board_share_artifact → board_artifact_share,
//   ask_oracle → query_oracle, oracle_suggest_connector → connector_suggest,
//   list_integrations → connector_binding_list, list_connector_catalog → connector_list.
// Mirrors Claude's TaskCreate/TaskUpdate/TaskList/TaskGet vocabulary on the board family + drops
// actor prefix on oracle_*. Fleet-wide cache bust; re-warms after first Oracle session.
// Bumped 2026-05-30 — Oracle's self-disclosed model changed from claude-sonnet-4-6
// to claude-haiku-4-5-20251001 (cost floor; per-Nomik upgrade still possible via
// persona.model). Intentional fleet-wide cache bust.
// Single source of truth lives in test/_oracle-prompt-lock.ts — both this test
// and engines-oracle-hosted-helpers-test.ts import it so a one-side bump can no
// longer silently drift the two locks (caught us in sibling-session work where
// only one of the two was updated and CI flagged it a turn later).
const LOCKED_SHA256 = ORACLE_PROMPT_LOCKED_SHA256;

test('oracle-prompt-stable: ORACLE_PLATFORM_PROMPT bytes unchanged (fleet cache-prefix lock)', () => {
  const actual = createHash('sha256').update(ORACLE_PLATFORM_PROMPT, 'utf8').digest('hex');
  assert.equal(
    actual,
    LOCKED_SHA256,
    'ORACLE_PLATFORM_PROMPT changed — this busts the fleet-wide prompt cache (D58). If intentional, ' +
      `update ORACLE_PROMPT_LOCKED_SHA256 in test/_oracle-prompt-lock.ts to ${actual} and explain why in the commit.`,
  );
});

// ORACLE_AGENT-AS-ORACLE D-WARD-1: the oracle paragraph must be present + name the
// data-grounded query tools + the catalog-gap escalation path.
// 2026-05-31 (Connector Plane Phase 1): `connector_binding_list` dropped from the
// required-tool list — it's deprecated and removed in Phase 2; `connector_list` now
// returns the catalog × binding inline join (the single source of truth).
test('oracle-prompt: contains the CAPABILITY ORACLE paragraph (D-WARD-1)', () => {
  assert.ok(ORACLE_PLATFORM_PROMPT.includes('CAPABILITY ORACLE'),
    'ORACLE_PLATFORM_PROMPT must declare Nomik as the workspace capability oracle');
  for (const tool of ['connector_list', 'agent_describe', 'workflow_list']) {
    assert.ok(ORACLE_PLATFORM_PROMPT.includes(tool),
      `oracle paragraph must mention ${tool} (the data-grounded query tools)`);
  }
  assert.ok(ORACLE_PLATFORM_PROMPT.includes('connector_suggest'),
    'oracle paragraph must reference connector_suggest (the inline-card emit)');
  assert.ok(ORACLE_PLATFORM_PROMPT.includes('approval_request'),
    'oracle paragraph must route catalog gaps via approval_request (D-WARD-7; renamed from request_approval per APPROVAL-FLOW-REDESIGN Phase ε / D-AP-11)');
  // Phase 1 anti-regression: the deprecated tool must NOT be promoted in the prompt
  // (it is still callable via the static catalog for back-compat). If it reappears,
  // the model will fall back to the two-tool dance that caused the false-positive
  // "Google Workspace is already configured in this workspace" hallucination.
  assert.ok(!ORACLE_PLATFORM_PROMPT.includes('connector_binding_list'),
    'connector_binding_list is deprecated (Phase 1) — the prompt must not route to it');
  // Phase 1 — `binding.status` is the new connection-truth field; the prompt must
  // teach Nomik to read it instead of the deprecated `configured` flag.
  assert.ok(ORACLE_PLATFORM_PROMPT.includes('binding.status'),
    'prompt must teach Nomik that `binding.status` is the connection-truth field');
  assert.ok(!/\bconfigured\s+flag\b/i.test(ORACLE_PLATFORM_PROMPT) || ORACLE_PLATFORM_PROMPT.includes('There is NO `configured` field'),
    'if the word "configured" appears, it must be in the no-configured-field warning, not as a positive instruction');
});

// ORACLE_AGENT-AS-ORACLE: no dotted MCP tool name in Oracle's prompt. asTools.ts
// sanitizes dot→underscore, so the model dispatches via the underscored name;
// dotted prose in the prompt would prime the model to emit invalid tool_use.
test('oracle-prompt: zero dotted MCP tool names (model sees sanitized names)', () => {
  // Phase 2: tool wire names now match bare names (no dots), so this is generic — any dotted
  // tool name in the prompt would prime invalid tool_use. Specific spot check on the legacy
  // dotted form (oracle.suggest_connector) which the rename retired.
  assert.ok(!ORACLE_PLATFORM_PROMPT.includes('oracle.suggest_connector'),
    'legacy dotted oracle.suggest_connector must not appear (renamed to connector_suggest)');
  assert.ok(!ORACLE_PLATFORM_PROMPT.includes('connector.suggest'),
    'no dotted form of connector tools — wire name is now connector_suggest (no dot)');
});

// CONNECT-CARD NARRATION FIX (2026-06-12, operator-reported "I never get the gmail widget connector").
// The shared base tells SPECIALISTS "NEVER call connector_suggest — those are Nomik's"; that line is
// rendered for Nomik too (the base is kind-uniform — per-kind differences live in THIS header). Nomik
// read it as a self-prohibition and NARRATED the card ("tap the card above") instead of CALLING the
// tool, so no clickable card ever appeared. The header must INVERT that rule for Nomik and forbid
// narrating the card. These asserts lock the fix against drift.
test('oracle-prompt: inverts the specialist connector_suggest prohibition for Nomik (connect-card emit fix)', () => {
  assert.ok(/you ARE Nomik, so those tools are YOURS/.test(ORACLE_PLATFORM_PROMPT),
    'header must invert the shared base\'s "those are Nomik\'s" prohibition — Nomik IS Nomik, so connector_suggest is its own tool to call');
  assert.ok(/EMIT the connect card by CALLING connector_suggest/.test(ORACLE_PLATFORM_PROMPT),
    'header must instruct Nomik to EMIT (call) the connect card, not describe it');
  assert.ok(/tap the card above/.test(ORACLE_PLATFORM_PROMPT) && /never narrate it/i.test(ORACLE_PLATFORM_PROMPT),
    'header must name + forbid the "tap the card above" narration anti-pattern (the observed failure)');
});

// INCIDENT-2026-05-29 Layer-2: persona must forbid permission-asking phrasings.
test('oracle-prompt: forbids permission-asking phrasing on callable tools', () => {
  assert.ok(ORACLE_PLATFORM_PROMPT.includes('FORBIDDEN'),
    'persona must name "FORBIDDEN" against permission-asking phrasing');
  assert.ok(ORACLE_PLATFORM_PROMPT.includes('Want me to'),
    'persona must explicitly cite the "Want me to…?" anti-pattern');
});

// INCIDENT-2026-05-29 Layer-2: oracle protocol must apply to BOTH fleet-agent DMs
// AND the operator asking in a channel. Wording was relaxed in the cleanup from
// "operator asking in any channel" to "operator in any channel" — semantics preserved.
test('oracle-prompt: oracle protocol applies to ANY caller (operator + fleet agent)', () => {
  assert.ok(ORACLE_PLATFORM_PROMPT.includes('ANY caller'),
    'oracle paragraph must say "ANY caller" so the operator-in-channel case is covered');
  assert.ok(/operator in any channel/i.test(ORACLE_PLATFORM_PROMPT),
    'oracle paragraph must explicitly mention "operator in any channel"');
});

// INCIDENT-2026-05-29 Layer-2 + Connector-Plane post-deploy QA #2: tool list itself decides
// connector binding state — the model must NOT pre-flight `connector_list({})` to "verify"
// every active dynamic tool, that splashes ~4KB of catalog into context every turn.
test('oracle-prompt: tool list is the truth for active connectors', () => {
  assert.ok(/in your (?:tool )?list/i.test(ORACLE_PLATFORM_PROMPT),
    'persona must teach: presence in the tool list = active integration');
  // The "do not re-verify via connector_list" rule replaces the older "BROWSE primitive"
  // framing — stronger contract. Match the new phrasing.
  assert.ok(/Do NOT (?:call|pre-flight) connector_list/i.test(ORACLE_PLATFORM_PROMPT) || /your tool list IS (?:the|that) verification/i.test(ORACLE_PLATFORM_PROMPT),
    'persona must explicitly forbid pre-flighting connector_list when the dynamic tool is already in the tool list');
  assert.ok(/IMMEDIATELY/.test(ORACLE_PLATFORM_PROMPT),
    'persona must instruct CALL connector_suggest IMMEDIATELY on inactive');
  // Post-deploy QA #2 — dynamic tool names use underscores, not dots.
  assert.ok(/UNDERSCORES/.test(ORACLE_PLATFORM_PROMPT) || /<kind>_<action>/.test(ORACLE_PLATFORM_PROMPT),
    'persona must teach the underscore convention so the model does not emit `google_workspace.users.messages.list`');
});

// Operator-rules round 1 (SPEAK FREELY) — Oracles do NOT need @-mention to respond.
// Cleanup re-phrased "@-mention precondition does NOT apply" → "DO NOT need to be @-mentioned";
// semantic check loosened to the new wording.
test('oracle-prompt: SPEAK FREELY override — no @-mention required', () => {
  assert.ok(ORACLE_PLATFORM_PROMPT.includes('SPEAK FREELY'),
    'persona must declare the SPEAK FREELY override section');
  assert.ok(/do NOT need to be @-mentioned/i.test(ORACLE_PLATFORM_PROMPT),
    'persona must say Nomik does NOT need to be @-mentioned to respond');
  assert.ok(/value to add/i.test(ORACLE_PLATFORM_PROMPT),
    'persona must name the floor: "value to add" (not "being addressed")');
  assert.ok(ORACLE_PLATFORM_PROMPT.includes('<speak_or_stay_silent>'),
    'persona must name the shared gate by its tag so the override target is unambiguous');
});

// Operator-rules round 1 + cleanup: ORGANIZE FIRST. The cleanup folded the short/fuzzy
// addendum into the main rule AND made the scaffolding-seed (board_task_create +
// connector_suggest + request_agent) part of the routing reflex.
test('oracle-prompt: ORGANIZE FIRST — routes routable asks + seeds scaffolding inside new channel', () => {
  assert.ok(ORACLE_PLATFORM_PROMPT.includes('ORGANIZE FIRST'),
    'persona must declare the ORGANIZE FIRST workspace-sanity reflex');
  assert.ok(/channel_create/.test(ORACLE_PLATFORM_PROMPT),
    'persona must name channel_create as the create-new-channel verb');
  assert.ok(/Continuing this in/.test(ORACLE_PLATFORM_PROMPT),
    'persona must teach the routing handoff phrase ("Continuing this in #<name>")');
  // The pointer must stay ONE line: the #<name> chip auto-links, so a hand-pasted URL or a
  // self-correction-to-add-a-link just duplicates the pointer (operator-reported, 2026-06-11).
  assert.ok(/do NOT paste a URL/i.test(ORACLE_PLATFORM_PROMPT),
    'persona must forbid pasting a raw URL on the pointer (the #<name> chip already links) — prevents the duplicate');
  // Short/fuzzy-asks override of "Ask before assuming" — the email-sorting probe's V.
  assert.ok(/INCLUDING short \/ fuzzy/i.test(ORACLE_PLATFORM_PROMPT),
    'persona must say short/fuzzy asks ALSO trigger ORGANIZE FIRST (closes V from email-sorting probe)');
  // Scaffolding seed — the operator's canonical example expected these inside the new channel.
  assert.ok(/board_task_create/.test(ORACLE_PLATFORM_PROMPT),
    'persona must name board_task_create as part of the inside-new-channel scaffolding seed');
  // Plan-first doctrine (2026-06-01, refined 2026-06-14 ACT-ON-PUSH-BACK): organizing (channel +
  // board) is allowed, and the PROPOSAL cards (connector_suggest / request_agent) are EMITTED with
  // the plan — the card IS the "needs your go", not a question. The WAIT applies only to EXECUTING
  // something irreversible (deploy/charge/spend/external-send). Closes T-team-hire-act-on-pushback-
  // not-reask, where a weak model cited the old "PAUSE before connector_suggest/request_agent"
  // wording to re-ask instead of emitting the cards.
  assert.ok(/PAUSE only before EXECUTING something irreversible/i.test(ORACLE_PLATFORM_PROMPT),
    'persona must PAUSE only before EXECUTING irreversible acts (not before proposing)');
  assert.ok(/PROPOSALS/.test(ORACLE_PLATFORM_PROMPT) && /connector_suggest/.test(ORACLE_PLATFORM_PROMPT) && /request_agent/.test(ORACLE_PLATFORM_PROMPT),
    'persona must name connector_suggest + request_agent as PROPOSALS (the card is the pause), not acts to gate');
  // PUSH-BACK clause (2026-06-14): an explicit "just proceed" closes the question — act on the
  // default, never re-ask. The load-bearing fix for the reproduced re-ask-after-pushback finding.
  assert.ok(/PUSH-BACK ENDS THE QUESTION/i.test(ORACLE_PLATFORM_PROMPT),
    'persona must collapse the pause on operator push-back (act-on-default, do not re-ask)');
  assert.ok(/check it yourself/i.test(ORACLE_PLATFORM_PROMPT) && /Never meet a push-back with more questions/i.test(ORACLE_PLATFORM_PROMPT),
    'persona must name the push-back triggers + forbid answering a push-back with questions');
});
