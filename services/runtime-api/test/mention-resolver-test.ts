#!/usr/bin/env tsx
// Unit tests — MENTIONS-PROTOCOL resolver (services/runtime-api/src/infrastructure/messaging/mentions.ts).
//
// Covers every primitive of the resolver:
//   • Plain @token body parse (single-word)
//   • Slack `<@id>` body parse (multi-word / id-explicit)
//   • Reserved tokens (@all / @here / @channel / @everyone / @operator / @humans / @nomik)
//   • Full-workspace-roster resolution (NOT bounded by channel.members) — D-MEN-2
//   • Structured mentions from send_message — merge with body-parse, structured wins — D-MEN-3
//   • Ghost mentions (structured-only, no body token) — D-MEN-12
//   • False-positive filter: email-shaped, fenced code blocks
//   • Reserved tokens expand to concrete kind:'agent' / 'human' refs (never kind:'reserved' on wire) — D-MEN-11
//
// Spec: docs/specs/AGENT-RUNTIME/MENTIONS-PROTOCOL.md
//
// Run:
//   pnpm --filter @agentworkspace/runtime-api exec tsx --test test/mention-resolver-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_STRUCTURED_MENTIONS,
  isReservedToken,
  resolveMentions,
  sanitizeStructuredMentions,
  type MentionRoster,
} from '../src/infrastructure/messaging/mentions';

// ── fixtures ─────────────────────────────────────────────────────────────────

const ROSTER: MentionRoster = {
  agents: [
    { id: 'agt-oracle', alias: 'Nomik' },
    { id: 'agt-atlas', alias: 'Atlas' },
    { id: 'agt-cfo', alias: 'CFO' },
    { id: 'agt-devin', alias: 'Devin' },
    { id: 'agt-max', alias: 'Max' },
  ],
  humans: [
    { id: 'usr-op', alias: 'gabriel' },
    { id: 'usr-cofounder', alias: 'avery' },
  ],
  channelAgentIds: new Set(['agt-atlas', 'agt-cfo']), // current channel: Atlas + CFO only
  oracleId: 'agt-oracle',
  currentOperatorId: 'usr-op',
};

// ── plain @token body parse ───────────────────────────────────────────────────

test('plain @alias resolves against the FULL workspace roster (not channel members)', () => {
  // Nomik is not a channel.members → still resolves (D-MEN-2)
  const out = resolveMentions({ content: 'hey @nomik can you check?', roster: ROSTER });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'agt-oracle');
  assert.equal(out[0].kind, 'agent');
  assert.equal(out[0].source, 'body');
});

test('kebab-normalized alias resolves a multi-word display name (INCIDENT-2026-06-02 F-a)', () => {
  // A specialist named "Frontend Eng" must resolve from the humanly-typed @frontend-eng
  // (kebab of the display name), not only its id-prefix.
  const roster: MentionRoster = { ...ROSTER, agents: [...ROSTER.agents, { id: 'agt-fe-7719594e', alias: 'Frontend Eng' }] };
  for (const handle of ['@frontend-eng', '@Frontend-Eng', '@frontend_eng']) {
    const out = resolveMentions({ content: `${handle} can you check the upgrade?`, roster });
    assert.equal(out.length, 1, `${handle} should resolve`);
    assert.equal(out[0].id, 'agt-fe-7719594e');
  }
});

test('plain @id (lowercase exact) resolves', () => {
  const out = resolveMentions({ content: 'cc @agt-cfo', roster: ROSTER });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'agt-cfo');
});

test('id-prefix matches when prefix ≥ 4 chars', () => {
  const out = resolveMentions({ content: 'ping @agt-de for review', roster: ROSTER });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'agt-devin');
});

test('id-prefix shorter than 4 chars does NOT match', () => {
  const out = resolveMentions({ content: 'see @ag for review', roster: ROSTER });
  assert.equal(out.length, 0);
});

test('multiple mentions in one message dedupe by id', () => {
  const out = resolveMentions({ content: '@nomik @nomik @atlas', roster: ROSTER });
  const ids = out.map((r) => r.id).sort();
  assert.deepEqual(ids, ['agt-atlas', 'agt-oracle']);
});

// ── Slack `<@id>` form (D-MEN-7) ──────────────────────────────────────────────

test('Slack <@id> form resolves the captured id', () => {
  const out = resolveMentions({ content: 'pls help <@agt-oracle>', roster: ROSTER });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'agt-oracle');
});

// ── reserved tokens (D-MEN-6 + D-MEN-11) ──────────────────────────────────────

test('@all expands to live AGENT members of THIS channel', () => {
  const out = resolveMentions({ content: '@all please review', roster: ROSTER });
  const ids = out.map((r) => r.id).sort();
  assert.deepEqual(ids, ['agt-atlas', 'agt-cfo']);
  for (const ref of out) assert.equal(ref.kind, 'agent'); // D-MEN-11: never 'reserved'
});

test('@here is a documented alias for @all', () => {
  const all = resolveMentions({ content: '@all hi', roster: ROSTER }).map((r) => r.id).sort();
  const here = resolveMentions({ content: '@here hi', roster: ROSTER }).map((r) => r.id).sort();
  assert.deepEqual(here, all);
});

test('@channel is a documented alias for @all', () => {
  const all = resolveMentions({ content: '@all hi', roster: ROSTER }).map((r) => r.id).sort();
  const channel = resolveMentions({ content: '@channel hi', roster: ROSTER }).map((r) => r.id).sort();
  assert.deepEqual(channel, all);
});

test('@everyone expands to ALL workspace agents (cross-channel, ungated dev-phase)', () => {
  const out = resolveMentions({ content: '@everyone urgent', roster: ROSTER });
  const ids = out.map((r) => r.id).sort();
  assert.deepEqual(ids, ['agt-atlas', 'agt-cfo', 'agt-devin', 'agt-max', 'agt-oracle']);
});

test('@operator expands to every human in the workspace', () => {
  const out = resolveMentions({ content: '@operator', roster: ROSTER });
  const ids = out.map((r) => r.id).sort();
  assert.deepEqual(ids, ['usr-cofounder', 'usr-op']);
  for (const ref of out) assert.equal(ref.kind, 'human');
});

test('@humans is an explicit synonym for @operator', () => {
  const op = resolveMentions({ content: '@operator', roster: ROSTER }).map((r) => r.id).sort();
  const hum = resolveMentions({ content: '@humans', roster: ROSTER }).map((r) => r.id).sort();
  assert.deepEqual(hum, op);
});

test('@nomik always resolves to the workspace Nomik (oracle reflex precondition)', () => {
  const out = resolveMentions({ content: '@nomik', roster: ROSTER });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'agt-oracle');
});

test('@nomik returns empty when no Nomik exists in the workspace', () => {
  const roster: MentionRoster = { ...ROSTER, oracleId: undefined };
  const out = resolveMentions({ content: '@nomik', roster });
  assert.equal(out.length, 0);
});

test('@you resolves to the CURRENT operator only (one human, not all)', () => {
  const out = resolveMentions({ content: 'please confirm @you', roster: ROSTER });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'usr-op');
  assert.equal(out[0].kind, 'human');
});

test('@you returns empty on background-loop paths (no currentOperatorId)', () => {
  const roster: MentionRoster = { ...ROSTER, currentOperatorId: undefined };
  const out = resolveMentions({ content: '@you', roster });
  assert.equal(out.length, 0);
});

test('@you is distinct from @operator (one human vs every human)', () => {
  const you = resolveMentions({ content: '@you', roster: ROSTER });
  const operator = resolveMentions({ content: '@operator', roster: ROSTER });
  assert.equal(you.length, 1);
  assert.equal(operator.length, 2); // both humans
});

test('isReservedToken matches every documented form (case-insensitive)', () => {
  for (const t of ['all', 'here', 'channel', 'everyone', 'operator', 'humans', 'you', 'oracle']) {
    assert.equal(isReservedToken(t), true, t);
    assert.equal(isReservedToken(t.toUpperCase()), true, t.toUpperCase());
  }
  assert.equal(isReservedToken('atlas'), false);
});

// ── structured mentions (D-MEN-3) ─────────────────────────────────────────────

test('structured mentions resolve against the FULL roster + reserved tokens', () => {
  const out = resolveMentions({ content: 'no body mention', structured: ['oracle'], roster: ROSTER });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'agt-oracle');
  assert.equal(out[0].source, 'structured');
});

test('structured wins on conflict with body (source becomes merged)', () => {
  const out = resolveMentions({ content: '@nomik hi', structured: ['oracle'], roster: ROSTER });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'agt-oracle');
  assert.equal(out[0].source, 'merged');
});

test('body + structured produce a union (no double-counting)', () => {
  const out = resolveMentions({ content: '@atlas can you?', structured: ['oracle'], roster: ROSTER });
  const ids = out.map((r) => r.id).sort();
  assert.deepEqual(ids, ['agt-atlas', 'agt-oracle']);
});

// ── ghost mentions (D-MEN-12) ─────────────────────────────────────────────────

test('structured-only mention (no body token) is honoured — D-MEN-12 ghost mention', () => {
  // No `@nomik` in the body, but routing still fires from the structured channel.
  const out = resolveMentions({ content: 'just a heads-up', structured: ['oracle'], roster: ROSTER });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'agt-oracle');
  assert.equal(out[0].source, 'structured');
});

// ── false-positive filter (D-MEN-8) ───────────────────────────────────────────

test('email-shaped tokens are NOT mentions (preceded by alphanumeric)', () => {
  // alex@acme.io previously matched @acme; with the email-prefix filter it must not.
  const rosterWithAcme: MentionRoster = {
    ...ROSTER,
    agents: [...ROSTER.agents, { id: 'agt-acme', alias: 'acme' }],
  };
  const out = resolveMentions({ content: 'reach me at alex@acme.io for anything', roster: rosterWithAcme });
  assert.equal(out.length, 0);
});

test('fenced code blocks are stripped before parsing', () => {
  const content = 'here is the snippet:\n```\nconst x = "@nomik";\n```\nthat is all';
  const out = resolveMentions({ content, roster: ROSTER });
  assert.equal(out.length, 0);
});

test('inline code spans are stripped before parsing', () => {
  const out = resolveMentions({ content: 'avoid `@nomik` in prose', roster: ROSTER });
  assert.equal(out.length, 0);
});

test('a real @nomik OUTSIDE code blocks still matches even when one is inside', () => {
  const content = 'see ```@here ignored``` but @nomik please';
  const out = resolveMentions({ content, roster: ROSTER });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'agt-oracle');
});

// ── alias resolution edge cases ──────────────────────────────────────────────

test('case-insensitive alias match', () => {
  // @ATLAS (uppercase) resolves the agent aliased 'Atlas' — the resolver lowercases both sides.
  const out = resolveMentions({ content: 'cc @ATLAS', roster: ROSTER });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'agt-atlas');
});

test('unknown token resolves to nothing (silent drop, not throw)', () => {
  const out = resolveMentions({ content: '@nobody @ghost', roster: ROSTER });
  assert.equal(out.length, 0);
});

// ── sanitizeStructuredMentions: HTTP/MCP boundary contract (D-MEN-3) ──────────

test('sanitizer returns undefined for non-array input (callers fall through to body-parse)', () => {
  assert.equal(sanitizeStructuredMentions(undefined), undefined);
  assert.equal(sanitizeStructuredMentions(null), undefined);
  assert.equal(sanitizeStructuredMentions('oracle'), undefined);
  assert.equal(sanitizeStructuredMentions({ id: 'x' }), undefined);
});

test('sanitizer returns undefined for an empty array (so the gateway falls through to body-only)', () => {
  assert.equal(sanitizeStructuredMentions([]), undefined);
});

test('sanitizer strips a leading @ and accepts valid tokens', () => {
  // Pure string sanitizer — strips a leading @ and validates shape; it does NOT map alias→id
  // (no roster here), so '@nomik' stays 'nomik'.
  assert.deepEqual(sanitizeStructuredMentions(['@nomik', 'cfo', '@agt-atlas']), ['nomik', 'cfo', 'agt-atlas']);
});

test('sanitizer drops non-string entries silently', () => {
  assert.deepEqual(sanitizeStructuredMentions(['oracle', 42, null, undefined, 'cfo']), ['oracle', 'cfo']);
});

test('sanitizer drops malformed tokens (illegal chars / too long)', () => {
  assert.deepEqual(sanitizeStructuredMentions(['oracle', 'has space', 'bad/slash', 'a'.repeat(200), 'cfo']), ['oracle', 'cfo']);
});

test('sanitizer caps at MAX_STRUCTURED_MENTIONS', () => {
  const huge = Array.from({ length: 100 }, (_, i) => `agt-${i}`);
  const out = sanitizeStructuredMentions(huge)!;
  assert.equal(out.length, MAX_STRUCTURED_MENTIONS);
  assert.equal(out[0], 'agt-0');
  assert.equal(out[MAX_STRUCTURED_MENTIONS - 1], `agt-${MAX_STRUCTURED_MENTIONS - 1}`);
});

test('sanitizer output is what the resolver accepts as `structured`', () => {
  // Round-trip: sanitize a raw body array → feed to resolver → typed AgentRef[].
  const structured = sanitizeStructuredMentions(['@nomik', 'cfo']);
  const out = resolveMentions({ content: '', structured, roster: ROSTER });
  const ids = out.map((r) => r.id).sort();
  assert.deepEqual(ids, ['agt-cfo', 'agt-oracle']);
  for (const ref of out) assert.equal(ref.source, 'structured');
});

// ── invariant: wire envelope never carries kind:'reserved' (D-MEN-11) ─────────

test('every returned ref has kind in {agent, human} — never reserved on wire', () => {
  const out = resolveMentions({
    content: '@nomik @everyone @operator @all @here @channel @humans @atlas',
    roster: ROSTER,
  });
  for (const ref of out) {
    assert.ok(ref.kind === 'agent' || ref.kind === 'human', `unexpected kind: ${ref.kind}`);
  }
});
