// Test for skills-context — the materialization path that makes injected/created team skills
// actually CONSUMED. ROOT-1 (COGNITIVE-PRIMITIVES-AUDIT F1): the knowledge LIST endpoint
// (?type=skill) ships only `snippet` (LEFT(body,280)), never `body`, so the old loop read
// `it.body` (always undefined) and skipped EVERY skill — nothing materialized, the hint was
// always empty. The fix lists ids+titles, then fetches each skill's FULL body via the per-id
// GET /knowledge/:itemId endpoint before materializing.
//
// This test stubs global.fetch to return the REAL wire shapes:
//   - list:   { data: { items: [{ id, title, snippet, type, scope, status, tags }], nextCursor } }
//   - per-id: { data: { item: { id, title, body, type, scope, status, tags } } }
// and asserts the module (a) materializes a SKILL.md on the filesystem the dedicated skill
// tools read, and (b) produces a non-empty getSkillHint. On current main both fail (no body
// → no skill row → empty hint, no file).
//
// Run via `tsx --test test/skills-context-test.ts`. Env MUST be set before importing the
// module under test — its config consts (WORKSPACES_API_URL / WORKSPACE_ID / SKILLS_DIRS)
// are captured at import time. So we set env, then require().

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SKILLS_ROOT = mkdtempSync(join(tmpdir(), 'skills-ctx-'));

// Env captured at module import time — set BEFORE the require() below.
process.env.WORKSPACES_API_URL = 'http://workspaces.test';
process.env.WORKSPACE_ID = 'ws-00000000-0000-0000-0000-000000000001';
process.env.SKILLS_DIRS = SKILLS_ROOT;
process.env.AGENT_API_TOKEN = 'test-agent-token'; // getAgentToken() falls back to this when no token file
process.env.AGENT_API_TOKEN_FILE = join(SKILLS_ROOT, '__no_such_token_file__');

// eslint-disable-next-line @typescript-eslint/no-var-requires
const mod = require('../src/skills-context.ts') as {
  refreshWorkspaceSkills: () => Promise<void>;
  getSkillHint: (messageText?: string) => Promise<string>;
  getLoadedSkills: () => Array<{ name: string; title: string; body: string; rules: string }>;
  buildTurnHints: (toolNames: readonly string[], userText: string, opts?: { trustedAsk?: boolean }) => Promise<{ connectorLine: string; skillLine: string; appliedSkills: Array<{ name: string; title: string }> }>;
};

const SKILL_ID = '11111111-1111-1111-1111-111111111111';
const SKILL_TITLE = 'Chase overdue invoices';
const SKILL_BODY = [
  '# Chase overdue invoices',
  'Use when a customer has an unpaid invoice past its due date.',
  '',
  'RULES (must follow):',
  '- Always compute the remaining balance (invoice total minus payments), never the original total.',
  '- State the currency explicitly on every amount.',
  '- Group by customer; send one consolidated reminder per customer.',
].join('\n');

const originalFetch = global.fetch;

let captured: Array<{ url: string; authHeader: string }> = [];
// Per-test override for the semantic skill-hint endpoint. null ⇒ respond 404 (so getSkillHint falls
// back to the token path, the default for the materialization + token tests). Set it to a wire body
// to exercise the semantic path.
let semanticBody: unknown = null;

beforeEach(() => {
  captured = [];
  semanticBody = null;
  // Stub fetch to return the REAL two-stage shapes: body-less list summaries, then full body per id.
  global.fetch = (async (url: string, init?: RequestInit) => {
    const u = typeof url === 'string' ? url : String(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    captured.push({ url: u, authHeader: headers.Authorization ?? '' });

    // Semantic skill-hint endpoint: /knowledge/skill-hint?q=… — vector cosine selection.
    if (u.includes('/knowledge/skill-hint')) {
      if (semanticBody == null) return new Response(JSON.stringify({ success: false }), { status: 404 });
      return new Response(JSON.stringify(semanticBody), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    // List endpoint: ?type=skill — summaries only (snippet, NO body), like mapSummary().
    if (u.includes('/knowledge?') || /\/knowledge\?type=skill/.test(u)) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            items: [
              {
                id: SKILL_ID,
                type: 'skill',
                scope: 'workspace',
                agentId: null,
                title: SKILL_TITLE,
                snippet: SKILL_BODY.slice(0, 280), // LEFT(body, 280) — truncates the RULES
                tags: ['invoices', 'collections'],
                status: 'active',
              },
            ],
            nextCursor: null,
          },
          metadata: { requestId: 'r1' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    // Per-id endpoint: /knowledge/:itemId — full item with body, like mapItem().
    if (u.includes(`/knowledge/${SKILL_ID}`)) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            item: {
              id: SKILL_ID,
              workspaceId: process.env.WORKSPACE_ID,
              type: 'skill',
              scope: 'workspace',
              agentId: null,
              title: SKILL_TITLE,
              body: SKILL_BODY,
              tags: ['invoices', 'collections'],
              status: 'active',
              createdByPrincipalId: null,
              createdAt: '2026-06-05T00:00:00.000Z',
              retiredAt: null,
            },
          },
          metadata: { requestId: 'r2' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify({ success: false }), { status: 404 });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
});

test('refreshWorkspaceSkills: fetches the FULL body per id and materializes a SKILL.md (not the body-less list)', async () => {
  await mod.refreshWorkspaceSkills();

  // The module must have made BOTH calls: the list, then the per-id body fetch.
  assert.ok(captured.some((c) => /\/knowledge\?type=skill/.test(c.url)), 'should call the list endpoint');
  assert.ok(captured.some((c) => c.url.includes(`/knowledge/${SKILL_ID}`)), 'should call the per-id body endpoint');
  // Every call carries the agent bearer token.
  assert.ok(captured.every((c) => c.authHeader === 'Bearer test-agent-token'), 'all calls bearer-authed');

  // A skill row exists in memory, carrying the FULL body (not the truncated snippet).
  const skills = mod.getLoadedSkills();
  assert.equal(skills.length, 1, 'exactly one skill loaded');
  assert.equal(skills[0].name, 'chase-overdue-invoices');
  assert.ok(skills[0].body.includes('Group by customer'), 'full body present (would be cut at 280 in snippet)');
  assert.ok(skills[0].rules.includes('remaining balance'), 'RULES extracted from full body');

  // It was materialized onto the filesystem the dedicated skill tools read.
  const skillMd = join(SKILLS_ROOT, 'chase-overdue-invoices', 'SKILL.md');
  assert.ok(existsSync(skillMd), 'SKILL.md materialized on disk');
  const written = readFileSync(skillMd, 'utf8');
  assert.match(written, /name: chase-overdue-invoices/);
  assert.match(written, /Group by customer/, 'materialized file carries the full body');
});

test('getSkillHint: relevance-gated (strong match pushes RULES · unrelated turn surfaces nothing)', async () => {
  // Strong-matching request → the team procedure (RULES) is pushed inline (the proven reliability lever).
  const matched = await mod.getSkillHint('customer has an overdue unpaid invoice past due date — chase it');
  assert.match(matched, /TEAM PROCEDURE/, 'strong match pushes the governing procedure');
  assert.match(matched, /chase-overdue-invoices/);

  // RELEVANCE-GATING: an unrelated turn that shares no distinctive token with any skill surfaces
  // NOTHING — the per-turn hint is no longer the whole-catalog menu (which tempted the agent to
  // over-apply an irrelevant baseline skill — L-baseline-seeding-skill-selection-drift). skill_list
  // still lists every materialized skill on demand.
  const unrelated = await mod.getSkillHint('hello there, lovely weather today');
  assert.equal(unrelated, '', 'an unrelated turn surfaces no skills (relevance-gated, not the full menu)');
});

test('getSkillHint: SEMANTIC path — cosine floor pushes RULES, mid-score is discovery, abstain beats token, embedder-down falls back', async () => {
  await mod.refreshWorkspaceSkills(); // populate SKILLS (the chase skill); semantic hits map back by title

  // (a) Top cosine ≥ STRONG floor (0.64) → inline RULES push, driven by SEMANTICS even when the turn
  //     shares no distinctive token with the skill (so this can only come from the semantic path).
  semanticBody = { success: true, data: { embedded: true, hits: [{ item: { title: SKILL_TITLE }, score: 0.70 }] } };
  const strong = await mod.getSkillHint('please handle the billing follow-ups for me');
  assert.match(strong, /TEAM PROCEDURE/, 'cosine ≥ 0.64 pushes the governing procedure on weak token overlap');
  assert.match(strong, /chase-overdue-invoices/);

  // (b) Between the DISCOVERY floor (0.60) and the STRONG floor (0.62) → named for skill_load, not pushed.
  semanticBody = { success: true, data: { embedded: true, hits: [{ item: { title: SKILL_TITLE }, score: 0.61 }] } };
  const mid = await mod.getSkillHint('please handle the billing follow-ups for me');
  assert.doesNotMatch(mid, /TEAM PROCEDURE/, 'a sub-strong cosine is discovery-only, not a forced procedure');
  assert.match(mid, /Possibly-relevant team skills/);
  assert.match(mid, /chase-overdue-invoices/);

  // (b2) Above SIM_FLOOR (returned) but BELOW the discovery floor (0.60) → abstain, NOT even named. A
  //      task with no governing skill must not be nudged toward a loosely-related one (the drift fix).
  semanticBody = { success: true, data: { embedded: true, hits: [{ item: { title: SKILL_TITLE }, score: 0.57 }] } };
  const looseOnly = await mod.getSkillHint('please handle the billing follow-ups for me');
  assert.equal(looseOnly, '', 'a sub-discovery-floor hit is not surfaced at all (abstain)');

  // (c) Semantic AUTHORITATIVE abstain (embedded:true, hits:[]) beats a strong TOKEN match — the turn
  //     token-matches chase, but semantic said nothing fits and we honor it (the drift fix).
  semanticBody = { success: true, data: { embedded: true, hits: [] } };
  const abstain = await mod.getSkillHint('customer has an overdue unpaid invoice past due date — chase it');
  assert.equal(abstain, '', 'semantic abstain is authoritative — no token fallback');

  // (d) Embedder OUTAGE (embedded:false) → token fallback, which DOES strong-match this turn.
  semanticBody = { success: true, data: { embedded: false, hits: [] } };
  const fallback = await mod.getSkillHint('customer has an overdue unpaid invoice past due date — chase it');
  assert.match(fallback, /TEAM PROCEDURE/, 'embedder down → token fallback still pushes the governing procedure');

  // (e) PREAMBLE STRIP — the worker prepends a "[Context — today is …]" date block to the turn; skill
  //     SELECTION must embed the ACTUAL ask, not the preamble (which mis-scored channel-sweep 0.665 vs
  //     0.561 clean). Assert the q= sent to skill-hint has the leading bracketed line stripped.
  semanticBody = { success: true, data: { embedded: true, hits: [] } };
  captured.length = 0;
  await mod.getSkillHint('[Context — today is 2026-06-05 (Fri, 05 Jun 2026 UTC). Resolve "today" from this.]\nreconcile the bank accounts against our invoices');
  const hintCall = captured.find((c) => c.url.includes('/knowledge/skill-hint'));
  assert.ok(hintCall, 'skill-hint endpoint was queried');
  const q = decodeURIComponent((hintCall.url.match(/[?&]q=([^&]*)/) || [])[1] || '');
  assert.doesNotMatch(q, /Context — today/, 'the date-context preamble is stripped from the selection query');
  assert.match(q, /reconcile the bank accounts/, 'the substantive ask is what gets embedded');

  // (f) FULL channel framing — the worker wraps the ask in a date block + channel/board header +
  //     "You are @Nomik, in MAIN of … Follow your protocol …" then a "---" separator then the ask.
  //     The channel-heavy framing is exactly what mis-pushed channel-sweep; selection must embed only
  //     the post-"---" ask.
  semanticBody = { success: true, data: { embedded: true, hits: [] } };
  captured.length = 0;
  const framed = [
    '[Context — today is 2026-06-05 (Fri, 05 Jun 2026 UTC). Resolve "today" from this.]',
    '[#qa-train-x · members here: @Nomik]',
    '[BOARD: (none)]',
    'You are @Nomik, in MAIN of #qa-train-x (channel="grp.abc"). Reply in MAIN. To open a sub-discussion add thread="m1".',
    'Follow your protocol: orient → (raise_hand) → decide → claim → act → announce.',
    '---',
    'do a proper review of the auth changes the way we want it done here',
  ].join('\n');
  await mod.getSkillHint(framed);
  const fc = captured.find((c) => c.url.includes('/knowledge/skill-hint'));
  const fq = decodeURIComponent((fc.url.match(/[?&]q=([^&]*)/) || [])[1] || '');
  assert.doesNotMatch(fq, /in MAIN of|Follow your protocol|sub-discussion|BOARD/, 'all channel/protocol framing stripped');
  assert.equal(fq, 'do a proper review of the auth changes the way we want it done here', 'only the post-"---" ask is embedded');
});

test('buildTurnHints: PROVENANCE gate — a strong match force-pushes ONLY on a human/workflow ask; an agent/system-triggered turn downgrades to discovery (TL-skill-influence-push-confabulation-feedback-loop)', async () => {
  await mod.refreshWorkspaceSkills(); // load the chase skill so semantic hits map back by title
  // A strong cosine hit (≥ the STRONG floor) that would normally force-push the skill's RULES inline.
  const strongHit = { success: true, data: { embedded: true, hits: [{ item: { title: SKILL_TITLE }, score: 0.70 }] } };
  const ask = 'please handle the billing follow-ups for me';

  // (a) trustedAsk:true — the operator's OWN message (or a workflow step the operator authored) → the
  //     governing procedure is force-pushed and attributed (unchanged: every validated 5/5 push is this).
  semanticBody = strongHit;
  const human = await mod.buildTurnHints([], ask, { trustedAsk: true });
  assert.match(human.skillLine, /TEAM PROCEDURE/, 'a human/workflow ask still force-pushes the governing RULES');
  assert.equal(human.appliedSkills.length, 1, 'the pushed skill is attributed as applied (drives the skill_applied event)');
  assert.equal(human.appliedSkills[0].name, 'chase-overdue-invoices');

  // (b) trustedAsk:false — SAME strong hit, but a peer-agent delegation / system event / self-
  //     continuation. NO force-push: downgraded to discovery (named for an optional skill_load), NOT
  //     applied. THIS is the cut that severs the confabulation feedback loop — a weak model's own
  //     finance narration, fed back as the next turn's content, can no longer force an off-domain skill.
  semanticBody = strongHit;
  const untrusted = await mod.buildTurnHints([], ask, { trustedAsk: false });
  assert.doesNotMatch(untrusted.skillLine, /TEAM PROCEDURE/, 'an agent/system-triggered turn does NOT force-push RULES');
  assert.match(untrusted.skillLine, /Possibly-relevant team skill/, 'the strong match is downgraded to discovery');
  assert.match(untrusted.skillLine, /chase-overdue-invoices/, 'the skill is still named for an optional skill_load');
  assert.equal(untrusted.appliedSkills.length, 0, 'a downgraded skill is NOT attributed as applied (no skill_applied chip)');

  // (c) omitted provenance defaults to trusted (force-push) — non-worker hosts / older callers unchanged.
  semanticBody = strongHit;
  const dflt = await mod.buildTurnHints([], ask);
  assert.match(dflt.skillLine, /TEAM PROCEDURE/, 'omitted provenance defaults to trusted (force-push) — back-compat');
  assert.equal(dflt.appliedSkills.length, 1);
});

test('MULTILINGUAL: a CJK skill matches a CJK turn on the token fallback + the Unicode slug avoids the "skill" collision', async () => {
  const m = mod as unknown as {
    __makeSkillRowForTest: (title: string, body: string) => { name: string };
    __setSkillsForTest: (rows: unknown[]) => void;
  };
  const body = ['# 数据库同步配置', '当需要同步数据库配置时使用。', '', 'RULES (must follow):', '- 先备份，再同步。'].join('\n');
  const row = m.__makeSkillRowForTest('数据库同步配置', body);
  // Unicode slug: the old `[^a-z0-9]` strip collapsed a CJK title to '' → every CJK skill became 'skill'.
  assert.notEqual(row.name, 'skill', 'a CJK title yields a real slug, not the collision fallback');
  m.__setSkillsForTest([row]);
  semanticBody = null; // 404 → force the token fallback (no embedder)
  // The old ASCII-only tokenize() returned {} for both the skill and the turn → 0 overlap → never matched.
  const hint = await mod.getSkillHint('请帮我处理数据库同步配置的问题');
  assert.notEqual(hint, '', 'a CJK turn now surfaces the matching CJK skill (token fallback is no longer blind to CJK)');
});

rmSyncSafe();
function rmSyncSafe(): void {
  process.on('exit', () => {
    try { rmSync(SKILLS_ROOT, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  });
}
