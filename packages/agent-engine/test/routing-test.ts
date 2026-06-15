#!/usr/bin/env tsx
// 🧭 AUTO MODEL ROUTING — unit tests (docs/specs/AUTO-MODEL-ROUTING.md).
// Covers: signal scoring, ladder resolution + graceful degradation, router
// hysteresis (sticky model / free effort), per-wire reasoning adapters (incl.
// capability gating), and classifier gating/parse.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

type Signals = typeof import('../src/routing/signals');
type Ladders = typeof import('../src/routing/ladders');
type RouterMod = typeof import('../src/routing/router');
type Adapters = typeof import('../src/routing/adapters');
type Classifier = typeof import('../src/routing/classifier');

const { extractSignals, complexityScore, recommend } = require('../src/routing/signals.ts') as Signals;
const { ladderFor, tierOf, hasLadder } = require('../src/routing/ladders.ts') as Ladders;
const { createRouter } = require('../src/routing/router.ts') as RouterMod;
const { reasoningParamsFor } = require('../src/routing/adapters.ts') as Adapters;
const { shouldClassify, parseClassification, classifierEnabled } = require('../src/routing/classifier.ts') as Classifier;

type RouteSignals = import('../src/routing/types').RouteSignals;

const base = (over: Partial<RouteSignals> = {}): RouteSignals => ({
  turnIndex: 1,
  inputChars: 100,
  hasCode: false,
  explicitHigh: false,
  explicitLow: false,
  orchestration: false,
  priorReasoningRatio: 0,
  priorToolDepth: 0,
  contextPct: 0,
  recentTruncation: false,
  recentToolErrors: 0,
  recentRetries: 0,
  ...over,
});

// ── signals ──────────────────────────────────────────────────────────────────
test('extractSignals: code + explicit intent detection', () => {
  const s = extractSignals({
    text: 'Please think hard about this. ```ts\nconst x = 1\n```',
    turnIndex: 0, priorToolDepth: 0, contextPct: 0,
    recentTruncation: false, recentToolErrors: 0, recentRetries: 0,
  });
  assert.equal(s.hasCode, true);
  assert.equal(s.explicitHigh, true);
  assert.equal(s.explicitLow, false);
});

test('extractSignals: low-intent phrase', () => {
  const s = extractSignals({
    text: 'quick — just tell me the capital of France',
    turnIndex: 0, priorToolDepth: 0, contextPct: 0,
    recentTruncation: false, recentToolErrors: 0, recentRetries: 0,
  });
  assert.equal(s.explicitLow, true);
});

test('complexityScore: trivial → 0, hard signals stack', () => {
  assert.equal(complexityScore(base({ inputChars: 50 })), 0);
  const hard = complexityScore(base({ inputChars: 7000, hasCode: true, priorToolDepth: 6, contextPct: 0.7 }));
  assert.ok(hard >= 5, `expected >=5, got ${hard}`);
});

test('complexityScore: truncation escalates; explicit clamps', () => {
  assert.ok(complexityScore(base({ recentTruncation: true })) >= 2);
  assert.equal(complexityScore(base({ inputChars: 9000, explicitLow: true })), 0, 'explicitLow clamps to 0');
  assert.ok(complexityScore(base({ inputChars: 10, explicitHigh: true })) >= 4, 'explicitHigh floors at 4');
});

test('orchestration intent: detected for team-formation, lifts a short turn off the fast/low rung', () => {
  // Detection: unambiguous team/initiative-orchestration phrasing only.
  for (const t of [
    'I want you to hire the team to build my agents-v2 GH project.',
    'stand up a squad for the migration',
    'orchestrate the rollout across the team',
    'kick off the referral program project',
    'assemble a crew to ship this',
  ]) {
    assert.equal(extractSignals({ text: t, turnIndex: 0, priorToolDepth: 0, contextPct: 0, recentTruncation: false, recentToolErrors: 0, recentRetries: 0 }).orchestration, true, `should detect: ${t}`);
  }
  // Does NOT over-fire on a plain "team" mention.
  for (const t of ["what's my team's status?", 'show me the team', 'add Bob to the team']) {
    assert.equal(extractSignals({ text: t, turnIndex: 0, priorToolDepth: 0, contextPct: 0, recentTruncation: false, recentToolErrors: 0, recentRetries: 0 }).orchestration, false, `should NOT fire: ${t}`);
  }
  // A short orchestration ask scores 0 WITHOUT the signal → fast/low/no-think; WITH it → ≥2 → balanced/medium/think ON.
  assert.equal(complexityScore(base({ inputChars: 50, orchestration: false })), 0);
  const withOrch = complexityScore(base({ inputChars: 50, orchestration: true }));
  assert.ok(withOrch >= 2, `orchestration bump expected >=2, got ${withOrch}`);
  assert.equal(recommend(withOrch).think, true, 'orchestration turn enables extended thinking');
  // Moderate, not a deep/max floor: a bare orchestration turn stays off the deep rung.
  assert.notEqual(recommend(withOrch).tier, 'deep', 'orchestration is a nudge, not a deep-tier floor');
});

// ── self-aware routing: the model's REVEALED reasoning effort ─────────────────────
test('revealed reasoning: the dominant non-explicit term, graded by how hard the model thought', () => {
  // Pure signal (base has no other bumps): the model rating its own difficulty by behavior.
  assert.equal(complexityScore(base({ priorReasoningRatio: 0.05 })), 0, 'negligible thinking → no bump');
  assert.equal(complexityScore(base({ priorReasoningRatio: 0.1 })), 1, 'non-trivial thinking → +1');
  assert.equal(complexityScore(base({ priorReasoningRatio: 0.25 })), 2, 'substantial thinking → +2');
  assert.equal(complexityScore(base({ priorReasoningRatio: 0.5 })), 3, 'half the turn spent thinking → +3');
  assert.equal(complexityScore(base({ priorReasoningRatio: 0.95 })), 3, 'caps at +3 (cost-disciplined — deep needs corroborating evidence)');
  // It enables extended thinking and lifts a turn off the fast/low rung on its own.
  assert.equal(recommend(complexityScore(base({ priorReasoningRatio: 0.5 }))).think, true);
  assert.equal(recommend(complexityScore(base({ priorReasoningRatio: 0.5 }))).tier, 'balanced');
});

test('extractSignals: priorReasoningRatio clamps to 0..1, defaults to 0', () => {
  const mk = (r?: number) => extractSignals({ text: 'x', turnIndex: 0, priorToolDepth: 0, contextPct: 0, recentTruncation: false, recentToolErrors: 0, recentRetries: 0, priorReasoningRatio: r });
  assert.equal(mk(1.5).priorReasoningRatio, 1, 'clamps above 1');
  assert.equal(mk(-0.3).priorReasoningRatio, 0, 'clamps below 0');
  assert.equal(mk(0.42).priorReasoningRatio, 0.42, 'passes a valid ratio through');
  assert.equal(mk(undefined).priorReasoningRatio, 0, 'defaults to 0 when omitted (turn 0 / no thinking signal)');
});

test('router: model self-rates — sustained heavy thinking + agentic depth escalates to the deep rung', () => {
  const r = createRouter({ provider: 'deepseek', anchorModel: 'deepseek-v4-flash' });
  // The model keeps spending ~80% of each turn thinking AND running deep tool loops — it's straining.
  // The EWMA climbs and, combined with the agentic-depth evidence, reaches the pricier deep model.
  let d = r.route(base({ turnIndex: 0, priorReasoningRatio: 0.8, priorToolDepth: 6 }));
  d = r.route(base({ turnIndex: 1, priorReasoningRatio: 0.8, priorToolDepth: 6 }));
  assert.equal(d.model, 'deepseek-v4-pro', 'sustained self-rated strain escalates the model');
  assert.match(d.reason, /self-rated:\d+%/, 'the decision log shows the model self-rating drove it');
});

test('router: revealed effort DECAYS — when the model stops thinking hard, the rung steps back down', () => {
  const r = createRouter({ provider: 'deepseek', anchorModel: 'deepseek-v4-flash' });
  // Drive it to deep.
  r.route(base({ turnIndex: 0, priorReasoningRatio: 0.9, priorToolDepth: 6 }));
  r.route(base({ turnIndex: 1, priorReasoningRatio: 0.9, priorToolDepth: 6 }));
  // Now the model breezes through — no thinking, no tools. The EWMA drains; hysteresis steps down.
  const a = r.route(base({ turnIndex: 2, priorReasoningRatio: 0 }));
  assert.equal(a.model, 'deepseek-v4-pro', 'sticky: holds for one easy turn');
  const b = r.route(base({ turnIndex: 3, priorReasoningRatio: 0 }));
  assert.notEqual(b.model, 'deepseek-v4-pro', 'self-rated effort drained → de-escalates (never artificially stuck deep)');
});

test('router: EWMA smooths — one spiky high-thinking turn does NOT instantly jump to deep alone', () => {
  const r = createRouter({ provider: 'anthropic', anchorModel: 'claude-haiku-4-5' });
  // A single turn of heavy thinking with no other evidence: ewma is halved on the first turn (0.4),
  // so the model self-rating alone is a balanced-tier nudge, not an instant Opus jump.
  const d = r.route(base({ turnIndex: 0, priorReasoningRatio: 0.8 }));
  assert.notEqual(d.tier, 'deep', 'one spiky thinking turn is smoothed, not an instant deep jump');
});

test('recommend: score → tier/effort/think', () => {
  assert.deepEqual(recommend(0), { tier: 'fast', effort: 'low', think: false });
  assert.equal(recommend(2).tier, 'balanced');
  assert.equal(recommend(2).effort, 'medium');
  assert.equal(recommend(5).tier, 'deep');
  assert.equal(recommend(5).effort, 'max');
  assert.equal(recommend(5).think, true);
});

// ── ladders ────────────────────────────────────────────────────────────────────
test('ladderFor: anthropic curated rungs', () => {
  const l = ladderFor('anthropic', 'claude-sonnet-4-6');
  assert.equal(l.fast, 'claude-haiku-4-5');
  assert.equal(l.balanced, 'claude-sonnet-4-6');
  assert.equal(l.deep, 'claude-opus-4-8');
});

test('ladderFor: deepseek flash for fast+balanced, pro for deep', () => {
  const l = ladderFor('deepseek', 'deepseek-v4-flash');
  assert.equal(l.fast, 'deepseek-v4-flash');
  assert.equal(l.balanced, 'deepseek-v4-flash');
  assert.equal(l.deep, 'deepseek-v4-pro');
});

test('ladderFor: unknown provider degrades to anchor-only (no model switching)', () => {
  const l = ladderFor('groq', 'llama-3.3-70b-versatile');
  assert.equal(l.fast, 'llama-3.3-70b-versatile');
  assert.equal(l.balanced, 'llama-3.3-70b-versatile');
  assert.equal(l.deep, 'llama-3.3-70b-versatile');
  assert.equal(hasLadder('groq'), false);
});

test('tierOf: reverse lookup with prefix-match', () => {
  assert.equal(tierOf('anthropic', 'claude-opus-4-8-20260101'), 'deep');
  assert.equal(tierOf('deepseek', 'deepseek-v4-pro'), 'deep');
  assert.equal(tierOf('anthropic', 'gpt-5'), undefined);
});

// ── router hysteresis ────────────────────────────────────────────────────────────
test('router: upgrades immediately on a complexity jump', () => {
  const r = createRouter({ provider: 'anthropic', anchorModel: 'claude-haiku-4-5' });
  const d = r.route(base({ inputChars: 8000, hasCode: true, priorToolDepth: 6, contextPct: 0.7 }));
  assert.equal(d.tier, 'deep');
  assert.equal(d.model, 'claude-opus-4-8');
});

test('router: does NOT downgrade on a single low turn (sticky), then steps after patience', () => {
  const r = createRouter({ provider: 'anthropic', anchorModel: 'claude-sonnet-4-6' });
  // Force deep.
  r.route(base({ recentTruncation: true, priorToolDepth: 6, inputChars: 8000 }));
  // One trivial turn — should stay deep (hysteresis).
  const a = r.route(base({ inputChars: 20, explicitLow: true }));
  assert.equal(a.tier, 'deep', 'sticky: holds after a single low turn');
  // Second trivial turn — steps down one rung.
  const b = r.route(base({ inputChars: 20, explicitLow: true }));
  assert.equal(b.tier, 'balanced', 'steps down one rung after patience');
});

test('router: classifier floor raises the rung for the turn only', () => {
  const r = createRouter({ provider: 'anthropic', anchorModel: 'claude-haiku-4-5' });
  r.noteClassifier('deep', true);
  const d = r.route(base({ turnIndex: 0, inputChars: 100 }));
  assert.equal(d.tier, 'deep');
  assert.equal(d.classifier, true);
  // Next turn without a classifier opinion + low demand → no longer forced deep
  // (held by hysteresis at deep for one turn, but not classifier-attributed).
  const d2 = r.route(base({ inputChars: 50, explicitLow: true }));
  assert.equal(d2.classifier, undefined);
});

// ── adapters (per wire, capability-gated) ────────────────────────────────────────
const decision = (over: Partial<import('../src/routing/types').RoutingDecision> = {}) => ({
  tier: 'balanced' as const, model: 'x', effort: 'high' as const, think: true, reason: '', ...over,
});

test('adapter anthropic: opus gets output_config.effort + adaptive thinking; max→xhigh', () => {
  const p = reasoningParamsFor({ wire: 'anthropic', provider: 'anthropic', model: 'claude-opus-4-8', decision: decision({ effort: 'max' }) });
  assert.deepEqual(p.output_config, { effort: 'xhigh' });
  assert.deepEqual(p.thinking, { type: 'adaptive', display: 'summarized' });
});

test('adapter anthropic: sonnet max→max (no xhigh)', () => {
  const p = reasoningParamsFor({ wire: 'anthropic', provider: 'anthropic', model: 'claude-sonnet-4-6', decision: decision({ effort: 'max' }) });
  assert.deepEqual(p.output_config, { effort: 'max' });
});

test('adapter anthropic: haiku gets NOTHING (effort 400s on haiku)', () => {
  const p = reasoningParamsFor({ wire: 'anthropic', provider: 'anthropic', model: 'claude-haiku-4-5', decision: decision() });
  assert.deepEqual(p, {});
});

test('adapter anthropic: low effort omits thinking', () => {
  const p = reasoningParamsFor({ wire: 'anthropic', provider: 'anthropic', model: 'claude-sonnet-4-6', decision: decision({ effort: 'low', think: false }) });
  assert.deepEqual(p.output_config, { effort: 'low' });
  assert.equal(p.thinking, undefined);
});

test('adapter anthropic-wire DeepSeek: NO Anthropic knobs (compat strips them)', () => {
  const p = reasoningParamsFor({ wire: 'anthropic', provider: 'deepseek', model: 'deepseek-v4-pro', decision: decision() });
  assert.deepEqual(p, {});
});

test('adapter openai: reasoning model gets reasoning_effort; open-weight no-op', () => {
  const r = reasoningParamsFor({ wire: 'openai', provider: 'openai', model: 'gpt-5.5', decision: decision({ effort: 'max' }) });
  assert.equal(r.reasoning_effort, 'xhigh');
  const llama = reasoningParamsFor({ wire: 'openai', provider: 'groq', model: 'llama-3.3-70b-versatile', decision: decision() });
  assert.deepEqual(llama, {});
});

test('adapter gemini: thinkingConfig budget gradient', () => {
  const hi = reasoningParamsFor({ wire: 'gemini', provider: 'google', model: 'gemini-3.1-pro', decision: decision({ effort: 'high' }) });
  assert.deepEqual(hi.thinkingConfig, { includeThoughts: true, thinkingBudget: -1 });
  const lo = reasoningParamsFor({ wire: 'gemini', provider: 'google', model: 'gemini-3.5-flash', decision: decision({ effort: 'low' }) });
  assert.deepEqual(lo.thinkingConfig, { includeThoughts: true, thinkingBudget: 512 });
});

// ── classifier gating + parse ────────────────────────────────────────────────────
test('classifier: gated to first turn, no explicit intent, non-trivial length', () => {
  assert.equal(shouldClassify(base({ turnIndex: 0, inputChars: 100 }), {} as NodeJS.ProcessEnv), true);
  assert.equal(shouldClassify(base({ turnIndex: 1, inputChars: 100 }), {} as NodeJS.ProcessEnv), false);
  assert.equal(shouldClassify(base({ turnIndex: 0, explicitHigh: true }), {} as NodeJS.ProcessEnv), false);
  assert.equal(shouldClassify(base({ turnIndex: 0, inputChars: 5 }), {} as NodeJS.ProcessEnv), false);
  assert.equal(shouldClassify(base({ turnIndex: 0, inputChars: 100 }), { AGENT_AUTO_CLASSIFIER: '0' } as unknown as NodeJS.ProcessEnv), false);
});

test('classifier: enabled flag default on', () => {
  assert.equal(classifierEnabled({} as NodeJS.ProcessEnv), true);
  assert.equal(classifierEnabled({ AGENT_AUTO_CLASSIFIER: '0' } as unknown as NodeJS.ProcessEnv), false);
});

test('classifier: parse one-word answers', () => {
  assert.deepEqual(parseClassification('hard'), { tier: 'deep', effortFloor: true });
  assert.deepEqual(parseClassification('Standard.'), { tier: 'balanced', effortFloor: true });
  assert.deepEqual(parseClassification('trivial'), { tier: 'fast', effortFloor: false });
  assert.equal(parseClassification('banana'), null);
});

// ── end-to-end scenario: a realistic DeepSeek conversation (escalate-on-evidence) ──
test('SCENARIO (deepseek): trivial→flash; hard→flash+high; truncation escalates→pro+max; sticky; de-escalate', () => {
  const sig = (over: Partial<Parameters<typeof extractSignals>[0]>) => extractSignals({ text: '', turnIndex: 5, priorToolDepth: 0, contextPct: 0, recentTruncation: false, recentToolErrors: 0, recentRetries: 0, ...over });
  const r = createRouter({ provider: 'deepseek', anchorModel: 'deepseek-v4-flash' });
  // 1. Trivial → fast rung (v4-flash), low effort.
  const t1 = r.route(sig({ text: 'thanks!', turnIndex: 0 }));
  assert.equal(t1.model, 'deepseek-v4-flash'); assert.equal(t1.effort, 'low');
  // 2. A long code ask (score 3) → balanced (still v4-flash; DeepSeek auto-scales its own effort)
  //    with HIGH effort — escalate-on-evidence reserves the pricier pro model.
  const t2 = r.route(sig({ text: '```ts\n' + 'x'.repeat(7000) + '\n```' }));
  assert.equal(t2.model, 'deepseek-v4-flash'); assert.equal(t2.effort, 'high');
  // 3. The turn truncated + deep tool loop + high context (score ≥5) → DEEP rung (v4-pro), max.
  const t3 = r.route(sig({ text: 'keep going', priorToolDepth: 6, contextPct: 0.7, recentTruncation: true }));
  assert.equal(t3.model, 'deepseek-v4-pro'); assert.equal(t3.effort, 'max');
  // 4. A short follow-up → STAYS on pro (hysteresis holds one cheap turn).
  const t4 = r.route(sig({ text: 'ok' }));
  assert.equal(t4.model, 'deepseek-v4-pro', 'sticky model survives one cheap turn');
  // 5. A second sustained trivial turn → de-escalates off pro.
  const t5 = r.route(sig({ text: 'thx' }));
  assert.notEqual(t5.model, 'deepseek-v4-pro', 'de-escalates after sustained low demand');
});

// ── eco mode ────────────────────────────────────────────────────────────────────────
test('eco: cost-minimizing — fast/low by default, balanced only on real complexity', () => {
  const r = createRouter({ provider: 'anthropic', anchorModel: 'claude-sonnet-4-6', mode: 'eco' });
  const base = (over: Partial<RouteSignals> = {}): RouteSignals => ({
    turnIndex: 5, inputChars: 100, hasCode: false, explicitHigh: false, explicitLow: false, orchestration: false,
    priorReasoningRatio: 0, priorToolDepth: 0, contextPct: 0, recentTruncation: false, recentToolErrors: 0, recentRetries: 0, ...over,
  });
  // A long code ask that auto routes to balanced/high → eco keeps it on the FAST rung.
  const d = r.route(base({ inputChars: 7000, hasCode: true }));
  assert.equal(d.tier, 'fast');
  assert.ok(d.effort === 'low' || d.effort === 'medium');
  assert.ok(d.reason.includes('mode=eco'));
});

test('eco: reaches deep ONLY when forced (explicit-high / truncation)', () => {
  const r = createRouter({ provider: 'deepseek', anchorModel: 'deepseek-v4-flash', mode: 'eco' });
  const forced = r.route(extractSignals({ text: 'think hard and architect this', turnIndex: 0, priorToolDepth: 0, contextPct: 0, recentTruncation: false, recentToolErrors: 0, recentRetries: 0 }));
  assert.equal(forced.model, 'deepseek-v4-pro'); // forced + score≥5 → deep even in eco
});

test('INVARIANT: eco is always cost-≤-auto (tier + effort) for every score', () => {
  const tRank = { fast: 0, balanced: 1, deep: 2 };
  const eRank = { low: 0, medium: 1, high: 2, max: 3 };
  for (let score = -2; score <= 10; score++) {
    for (const forced of [false, true]) {
      const a = recommend(score, 'auto', forced);
      const e = recommend(score, 'eco', forced);
      assert.ok(tRank[e.tier] <= tRank[a.tier], `eco tier ${e.tier} > auto ${a.tier} @score=${score} forced=${forced}`);
      assert.ok(eRank[e.effort] <= eRank[a.effort], `eco effort ${e.effort} > auto ${a.effort} @score=${score} forced=${forced}`);
    }
  }
});

// ── STRESS / fuzz: thousands of random sequences across every provider + mode ─────────
test('STRESS: router never crashes + always emits valid, in-ladder, capability-safe decisions', () => {
  // Deterministic LCG so failures reproduce.
  let seed = 0x12345678;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];

  const providers = ['anthropic', 'deepseek', 'openai', 'google', 'groq', 'xai', 'other'] as const;
  const anchors: Record<string, string> = {
    anthropic: 'claude-sonnet-4-6', deepseek: 'deepseek-v4-flash', openai: 'gpt-5-codex',
    google: 'gemini-2.5-flash', groq: 'llama-3.3-70b-versatile', xai: 'grok-4', other: 'mystery-model-9',
  };
  const wireFor: Record<string, 'anthropic' | 'openai' | 'gemini'> = {
    anthropic: 'anthropic', deepseek: 'anthropic', openai: 'openai', google: 'gemini', groq: 'openai', xai: 'openai', other: 'openai',
  };
  const TIERS = new Set(['fast', 'balanced', 'deep']);
  const EFFORTS = new Set(['low', 'medium', 'high', 'max']);
  let runs = 0;

  for (let i = 0; i < 4000; i++) {
    const provider = pick(providers);
    const anchor = anchors[provider];
    const mode = pick(['auto', 'eco'] as const);
    const r = createRouter({ provider: provider as Parameters<typeof createRouter>[0]['provider'], anchorModel: anchor, mode });
    const ladderModels = new Set(Object.values(ladderFor(provider as Parameters<typeof ladderFor>[0], anchor)));
    const turns = 1 + Math.floor(rnd() * 12);
    for (let t = 0; t < turns; t++) {
      const s: RouteSignals = {
        turnIndex: t,
        inputChars: Math.floor(rnd() * 12000),
        hasCode: rnd() < 0.4,
        explicitHigh: rnd() < 0.15,
        explicitLow: rnd() < 0.15,
        orchestration: rnd() < 0.15,
        priorReasoningRatio: rnd(),
        priorToolDepth: Math.floor(rnd() * 10),
        contextPct: rnd(),
        recentTruncation: rnd() < 0.2,
        recentToolErrors: Math.floor(rnd() * 4),
        recentRetries: Math.floor(rnd() * 3),
      };
      const d = r.route(s); runs++;
      // 1. Valid, in-ladder decision.
      assert.ok(TIERS.has(d.tier), `bad tier ${d.tier}`);
      assert.ok(EFFORTS.has(d.effort), `bad effort ${d.effort}`);
      assert.ok(ladderModels.has(d.model), `model ${d.model} not in ${provider} ladder`);
      assert.ok(typeof d.reason === 'string' && d.reason.length > 0);
      // 2. The adapter never emits an unsupported reasoning param.
      const p = reasoningParamsFor({ wire: wireFor[provider], provider: provider as Parameters<typeof ladderFor>[0], model: d.model, decision: d });
      const oc = (p as { output_config?: { effort?: string } }).output_config;
      if (/haiku/i.test(d.model)) assert.equal(oc, undefined, 'Haiku must never get output_config.effort (400s)');
      if (oc?.effort) {
        assert.ok(['low', 'medium', 'high', 'xhigh', 'max'].includes(oc.effort), `bad anthropic effort ${oc.effort}`);
        if (/sonnet/i.test(d.model)) assert.notEqual(oc.effort, 'xhigh', 'Sonnet has no xhigh');
      }
      const re = (p as { reasoning_effort?: string }).reasoning_effort;
      if (re) assert.ok(['low', 'medium', 'high', 'xhigh'].includes(re), `bad reasoning_effort ${re}`);
      const tc = (p as { thinkingConfig?: { thinkingBudget?: number } }).thinkingConfig;
      if (tc) assert.ok([512, 4096, -1, 24576].includes(tc.thinkingBudget as number), `bad gemini budget ${tc.thinkingBudget}`);
      // 3. Unknown providers (no curated ladder) never switch the model away from the anchor.
      if (provider === 'other') assert.equal(d.model, anchor, 'un-curated provider must stay on the anchor');
    }
  }
  assert.ok(runs >= 4000, `expected ≥4000 routed turns, got ${runs}`);
});

// ── end-to-end scenario: explicit user intent on the Anthropic lane ─────────────────
test('SCENARIO (anthropic): "think hard" → Opus xhigh+adaptive; "quick" → low effort', () => {
  const r = createRouter({ provider: 'anthropic', anchorModel: 'claude-sonnet-4-6' });
  // Explicit "think hard" floors score at 5 → deep rung (Opus 4.8) + max effort.
  const deep = r.route(extractSignals({ text: 'think hard about the tradeoffs here', turnIndex: 0, priorToolDepth: 0, contextPct: 0, recentTruncation: false, recentToolErrors: 0, recentRetries: 0 }));
  assert.equal(deep.model, 'claude-opus-4-8');
  assert.equal(deep.effort, 'max');
  // The adapter turns that into the real Anthropic knobs (max → xhigh on Opus + adaptive thinking):
  const p = reasoningParamsFor({ wire: 'anthropic', provider: 'anthropic', model: deep.model, decision: deep });
  assert.deepEqual(p.output_config, { effort: 'xhigh' });
  assert.deepEqual(p.thinking, { type: 'adaptive', display: 'summarized' });
  // A "quick" turn drops effort to low (model stays Opus one turn via hysteresis).
  const fast = r.route(extractSignals({ text: 'quick — yes or no?', turnIndex: 1, priorToolDepth: 0, contextPct: 0, recentTruncation: false, recentToolErrors: 0, recentRetries: 0 }));
  assert.equal(fast.effort, 'low');
});
