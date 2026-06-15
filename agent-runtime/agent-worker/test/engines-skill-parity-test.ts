#!/usr/bin/env tsx
// F9 engine-parity-skills — every engine surfaces team skills + the connector-reach hint identically.
//
// Before the fix, getSkillHint (which ALSO triggers the only skill-materialization refresh) and the
// active-connector hint were wired ONLY in claude.engine — so a gemini/openai/codex agent got NO
// skills at all (empty skill_load filesystem + no per-turn hint). The fix hoists both into the
// engine-agnostic buildTurnHints (src/skills-context.ts), called identically by all three engines'
// user-turn build.
//
// This test injects a known team skill via the __setSkillsForTest seam (the live path fetches from
// WORKSPACES_API_URL, which the unit harness has neither URL nor server for), then drives ONE user
// turn through EACH engine with an injected fake SDK client (same harness as engines-loop-test.ts).
// The fake records every request, so we assert the skill discovery line is present in the FIRST
// request the engine sent — i.e. it actually reached the model on every engine.
//
// RED on main: gemini/openai/codex never reference getSkillHint, so the skill line is absent from
// their requests (assertion fails for ≥3 of the 4 kits). GREEN after the hoist: all 4 carry it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/engineHost'; // engine-package host bindings (BUILT_IN_TOOLS + defaultHooks)
import { claudeEngine, codexEngine, geminiEngine, openaiEngine } from '@nomik/agent-engine';
import { __setSkillsForTest, __makeSkillRowForTest } from '../src/skills-context';

let threadSeq = 0;
const nextThread = () => `thread.skillparity.${threadSeq++}`;

// ── Per-engine fake kit (mirrors engines-loop-test.ts) ───────────────────────────────────────────
interface Kit {
  name: string;
  engine: { openSession: (opts: Record<string, unknown>) => EngineSession };
  fake: () => { calls: unknown[]; client: unknown };
  textTurn: (text: string) => unknown;
  extraOpts?: Record<string, unknown>;
}
interface EngineSession {
  enqueue: (t: { type: 'user'; message: { role: 'user'; content: string } }) => void;
  dispose: () => void;
  events: () => AsyncGenerator<{ type: string }>;
}

// Serve a single scripted final-text turn, recording each request's params for inspection.
function makeServe(turn: unknown): { calls: unknown[]; next: () => unknown } {
  const calls: unknown[] = [];
  return { calls, next: () => turn };
}

const claudeKit: Kit = {
  name: 'claude',
  engine: claudeEngine,
  textTurn: (text) => ({
    id: 'msg_x', model: 'claude-sonnet-4-5', role: 'assistant',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }),
  fake() {
    const s = makeServe(this.textTurn('done'));
    return {
      calls: s.calls,
      client: { messages: { stream: (params: unknown) => {
        s.calls.push(params);
        return {
          async *[Symbol.asyncIterator]() { /* no streamed blocks */ },
          finalMessage: async () => s.next(),
          abort: () => {},
        };
      } } },
    };
  },
};

const codexKit: Kit = {
  name: 'codex',
  engine: codexEngine,
  textTurn: (text) => ({
    id: 'cmpl_x', model: 'gpt-5-codex',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }),
  fake() {
    const s = makeServe(this.textTurn('done'));
    return {
      calls: s.calls,
      client: { chat: { completions: { stream: (params: unknown) => {
        s.calls.push(params);
        return {
          async *[Symbol.asyncIterator]() { /* no streamed chunks */ },
          finalChatCompletion: async () => s.next(),
          abort: () => {},
        };
      } } } },
    };
  },
};

const geminiKit: Kit = {
  name: 'gemini',
  engine: geminiEngine,
  textTurn: (text) => ({
    responseId: 'resp_x', text, functionCalls: [],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  }),
  fake() {
    const s = makeServe(this.textTurn('done'));
    return {
      calls: s.calls,
      client: { models: { generateContentStream: async (params: unknown) => {
        s.calls.push(params);
        const single = s.next();
        async function* gen() { yield single; }
        return gen();
      } } },
    };
  },
};

const openaiKit: Kit = {
  name: 'openai',
  engine: openaiEngine,
  textTurn: codexKit.textTurn,
  fake: codexKit.fake,
  extraOpts: { baseURL: 'http://local.test/v1' },
};

const kits = [claudeKit, codexKit, geminiKit, openaiKit];

// A team skill the per-turn hint must surface on EVERY engine. The ask (driveOneTurn) strongly
// matches this skill so the hint fires deterministically under relevance-gating — we only assert
// the skill is REACHABLE on all engines (parity), not which branch (push vs discovery) fires.
const SKILL_NAME = 'chase-overdue-invoices';
const SKILL_BODY = [
  '# Chase overdue invoices',
  'Use this when you need to chase customers about overdue invoices.',
  '',
  'RULES (must follow):',
  '- compute the remaining balance per invoice',
  '- group by customer',
].join('\n');

async function driveOneTurn(kit: Kit): Promise<{ calls: unknown[]; events: Array<{ type: string; skill?: string; title?: string }> }> {
  const { calls, client } = kit.fake();
  const session = kit.engine.openSession({
    threadId: nextThread(),
    systemPrompt: 'You are a test agent.',
    history: [],
    _client: client,
    ...(kit.extraOpts ?? {}),
  });
  // Strongly matches the chase skill (chase/overdue/invoices) so the hint deterministically fires
  // on EVERY engine — parity is the point. (Relevance-gating means a generic ask would surface
  // nothing; we want a guaranteed match here.)
  session.enqueue({ type: 'user', message: { role: 'user', content: 'chase the overdue invoices for our customers' } });
  const events: Array<{ type: string; skill?: string; title?: string }> = [];
  for await (const ev of session.events()) {
    events.push(ev as { type: string; skill?: string; title?: string });
    if (ev.type === 'turn_result') break;
  }
  session.dispose();
  return { calls, events };
}

for (const kit of kits) {
  test(`${kit.name}: an injected team skill reaches the model in the user turn (engine parity)`, async () => {
    __setSkillsForTest([__makeSkillRowForTest(SKILL_NAME, SKILL_BODY)]);
    try {
      const { calls } = await driveOneTurn(kit);
      assert.ok(calls.length >= 1, `${kit.name} should have made ≥1 request`);
      const sent = JSON.stringify(calls[0]);
      assert.ok(
        sent.includes('Possibly-relevant team skills') || sent.includes('TEAM PROCEDURE'),
        `${kit.name}: the per-turn skills hint must reach the model (skill line absent from the request)`,
      );
      assert.ok(
        sent.includes(SKILL_NAME),
        `${kit.name}: the injected skill name "${SKILL_NAME}" must appear in the request`,
      );
    } finally {
      __setSkillsForTest([]); // don't leak the injected skill into other tests in the same process
    }
  });

  test(`${kit.name}: no skills → no skill line (byte-for-byte unchanged path)`, async () => {
    __setSkillsForTest([]);
    const { calls } = await driveOneTurn(kit);
    const sent = JSON.stringify(calls[0]);
    assert.ok(!sent.includes('Possibly-relevant team skills'), `${kit.name}: must not emit a skill line when no skills are loaded`);
    assert.ok(!sent.includes('TEAM PROCEDURE'), `${kit.name}: must not emit a procedure block when no skills are loaded`);
  });

  // SKILL-IN-CHAT — the governing (strongly-matched) skill must be YIELDED as a skill_applied event on
  // every engine, so the worker can stamp it onto the turn and the chat reply shows "skill used". This
  // closes the gap the parity test above doesn't: that asserts the hint reaches the MODEL; this asserts
  // the influence push is also surfaced to the UI (the consumed-by-construction signal).
  test(`${kit.name}: a strongly-matched skill yields a skill_applied event (the chat "skill used" signal)`, async () => {
    __setSkillsForTest([__makeSkillRowForTest(SKILL_NAME, SKILL_BODY)]);
    try {
      const { events } = await driveOneTurn(kit);
      const applied = events.filter((e) => e.type === 'skill_applied');
      assert.equal(applied.length, 1, `${kit.name}: exactly one skill_applied for the governing skill`);
      assert.equal(applied[0].skill, SKILL_NAME, `${kit.name}: skill_applied carries the governing skill's slug`);
    } finally {
      __setSkillsForTest([]); // don't leak the injected skill into other tests in the same process
    }
  });

  test(`${kit.name}: no skills → no skill_applied event`, async () => {
    __setSkillsForTest([]);
    const { events } = await driveOneTurn(kit);
    assert.equal(events.filter((e) => e.type === 'skill_applied').length, 0, `${kit.name}: nothing applied when no skills loaded`);
  });
}
