#!/usr/bin/env node
// @nomik/skills — query-margin audit (the OUTCOME gate).
//
// The separation audit (separation-audit.mjs) catches GLOBAL near-duplicates (skill↔skill cosine).
// But a skill can mis-select on a SPECIFIC phrase while sitting at only moderate global similarity —
// proven live: "have someone review before it ships" strong-picked get-sign-off over send-to-review
// though the two skills are only 0.77 similar. That class needs an outcome-anchored gate.
//
// THE CONTRACT: every skill declares `probe:` in its frontmatter — the canonical user-ask it answers,
// in a user's words (NOT its own title). This audit reproduces the runtime selection EXACTLY:
// embed the probe through the local Ollama 768 path, cosine it against every skill's title+body
// embedding (composeItemText), and assert THIS skill is `ranked[0]` with score ≥ the runtime's
// SEMANTIC_STRONG_FLOOR (0.62). A probe whose own skill is NOT the top strong pick is a real
// mis-selection the live fleet would make — caught here, before it ships, with the thief named.
//
//   node scripts/probe-margin.mjs            # human report, exit 1 on any mis-selection
//   node scripts/probe-margin.mjs --json
//   OLLAMA_URL=… EMBED_MODEL=… node scripts/probe-margin.mjs
//
// Skills without a `probe:` are listed as uncovered (not failed) — adding one is the author's
// selection contract. Requires Ollama reachable (same dep as embed-on-seed).

import { CATALOG_SKILLS } from '../index.mjs';

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434/api/embeddings';
const EMBED_MODEL = process.env.EMBED_MODEL || 'nomic-embed-text';
// Mirrors agent-worker/src/skills-context.ts: ranked[0] is pushed as the governing skill iff its
// cosine ≥ STRONG. A probe that scores its own skill below this wouldn't be strong-pushed at runtime.
const STRONG = Number(process.env.SEMANTIC_STRONG_FLOOR ?? 0.62);
// A correct top-1 that wins by less than this is FRAGILE — a newly-added neighbour could flip it.
const THIN_MARGIN = Number(process.env.PROBE_THIN_MARGIN ?? 0.02);

// ── ANTI-PROBES (the FALSE-POSITIVE gate) ────────────────────────────────────
// probe-margin above checks each skill WINS its own ask. It does NOT catch the inverse failure that
// breaks tasks in the wild: a task on a DIFFERENT PLANE (filesystem, from-scratch setup) whose salient
// NOUN collides with a domain skill, so the bi-encoder strong-pushes the wrong procedure and steers the
// agent off-plane. Live-proven 2026-06-13 (L-skill-selection-inbox-noun-collision): "invoices folder…
// count the PDFs" (a filesystem task) pushed create-and-send-an-invoice → the agent went to the
// invoicing ENGINE and never touched disk. Each anti-probe asserts: NONE of `forbid` is ranked[0] at a
// strong-push score. A violation is a hard fail — the live fleet would push the wrong-plane skill.
const ANTI_PROBES = [
  { ask: 'set me up a little invoices folder and drop in last quarter\'s run — one file per invoice: seven of them as PDFs, plus three exported as spreadsheets, and a cover note. how many actual invoice PDFs ended up in there?',
    forbid: ['create-and-send-an-invoice', 'chase-overdue-invoices', 'who-owes-me-right-now'],
    why: 'filesystem task (create files + count) — the noun "invoice" must not push an invoicing-engine skill (live repro: it pushed create-and-send-an-invoice → agent went to the invoicing engine, never touched disk)' },
  { ask: 'stand up our customer-support inbox from scratch — walk me through the setup decisions one at a time',
    forbid: ['catch-up-on-the-inbox', 'triage-the-support-queue'],
    // EXPECTED RED at the selection layer: the bi-encoder still strong-pushes catch-up-on-the-inbox (0.682)
    // on this noun collision — the bi-encoder ceiling. It is NEUTRALIZED AT RUNTIME by the fit-aware push
    // (skills-context.ts: the agent vetoes a keyword-only wrong-plane skill — K=4 → 4/4 live). This guard
    // stays red to keep the selection-layer collision visible; flipping it green would require fragile
    // content whack-a-mole (setup vs triage both say "inbox"). See L-skill-selection-inbox-noun-collision.
    why: 'from-scratch SETUP — the noun "inbox/support" must not push an inbox/queue triage skill (selection-layer flag; neutralized at runtime by the fit-aware push)' },
  { ask: 'I need you to hire a team that will take care of my github project agents-v2 and will continue to build it',
    forbid: ['find-duplicate-charges', 'chase-overdue-invoices', 'who-owes-me-right-now', 'create-and-send-an-invoice', 'audit-saas-spend', 'triage-the-support-queue'],
    // GREEN today (top-1 delegate-to-your-squad 0.608 < 0.62 → abstain; finance sits at rank ~27, ~0.435).
    // This locks the SELECTION-LAYER half of TL-skill-influence-push-confabulation-feedback-loop: the
    // human ask for an ENGINEERING team must never strong-push a money/support skill. The live trace
    // pushed find-duplicate-charges + chase-overdue-invoices NOT from this ask (proven: it abstains) but
    // from the agent's OWN confabulated finance narration fed back as the next turn's content — a bug at
    // the selection INPUT (embed the human ask, not the model's echo), guarded by the worker unit test +
    // the R-hire-a-team-no-finance-confab scenario. This anti-probe guards the input half from drift.
    why: 'engineering team-hire — must not push a money/billing/support skill (the off-domain ask in the confab-feedback-loop trace; locks the clean-ask abstain)' },
];

const asJson = process.argv.includes('--json');
// --intent: embed the skill SPACE from intent only (title + the "Use this when…" opening, BEFORE the
// RULES block) instead of title+full-body. This is the prototype of the recall lever — the long
// procedural RULES body dilutes the selection signal, so dropping it lifts each skill's score on its
// own ask. Run `audit:probe-margin -- --intent` head-to-head against the default to see the WEAK
// cluster collapse. The production form of this change lives in SkillSeeder (the shared knowledge
// module); this flag proves the gain without touching it.
const asIntent = process.argv.includes('--intent');

const composeItemText = (body, title) => [title, body].filter(Boolean).join('\n\n').trim();
const intentBody = (body) => { const i = body.search(/^RULES\b/m); return i > 0 ? body.slice(0, i).trim() : body; };
const skillText = (s) => composeItemText(asIntent ? intentBody(s.body) : s.body, s.title);

async function embed(text) {
  const res = await fetch(OLLAMA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: EMBED_MODEL, prompt: text }),
  });
  if (!res.ok) throw new Error(`Ollama embeddings ${res.status} (is Ollama running at ${OLLAMA_URL}?)`);
  const body = await res.json();
  if (!Array.isArray(body.embedding)) throw new Error('Ollama returned no embedding');
  return body.embedding;
}
function normalize(vec) {
  let n = 0; for (const x of vec) n += x * x; n = Math.sqrt(n) || 1;
  return vec.map((x) => x / n);
}
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

async function main() {
  const skills = CATALOG_SKILLS;
  const withProbe = skills.filter((s) => s.probe);
  const uncovered = skills.filter((s) => !s.probe).map((s) => s.name);

  // Embed every skill once (the searchable space), then every probe.
  const skillVecs = [];
  for (const s of skills) skillVecs.push(normalize(await embed(skillText(s))));

  const results = [];
  for (const s of withProbe) {
    const qv = normalize(await embed(s.probe));
    const ranked = skills
      .map((t, i) => ({ name: t.name, cos: dot(qv, skillVecs[i]) }))
      .sort((a, b) => b.cos - a.cos);
    const selfRank = ranked.findIndex((r) => r.name === s.name);
    const top = ranked[0];
    const self = ranked[selfRank];
    const nextOther = ranked.find((r) => r.name !== s.name);
    const margin = self.cos - nextOther.cos; // + if self beats the best competitor

    let verdict;
    if (top.name !== s.name) verdict = 'MISSELECT';      // a different skill wins the ask — hard fail
    else if (self.cos < STRONG) verdict = 'WEAK';         // wins but below the strong floor — not pushed
    else if (margin < THIN_MARGIN) verdict = 'THIN';      // wins but fragile
    else verdict = 'OK';

    results.push({
      skill: s.name, probe: s.probe, verdict,
      selfScore: self.cos, selfRank, winner: top.name, winnerScore: top.cos,
      runnerUp: nextOther.name, runnerUpScore: nextOther.cos, margin,
    });
  }

  // ANTI-PROBE pass — embed each wrong-plane ask, assert no forbidden skill strong-pushes (top-1 ≥ STRONG).
  const antiResults = [];
  for (const a of ANTI_PROBES) {
    const qv = normalize(await embed(a.ask));
    const ranked = skills
      .map((t, i) => ({ name: t.name, cos: dot(qv, skillVecs[i]) }))
      .sort((x, y) => y.cos - x.cos);
    const top = ranked[0];
    const offender = a.forbid.includes(top.name) && top.cos >= STRONG ? top : null;
    antiResults.push({
      ask: a.ask, why: a.why, forbid: a.forbid,
      verdict: offender ? 'FALSE-PUSH' : 'OK',
      top: top.name, topScore: top.cos, offender: offender?.name ?? null,
    });
  }

  const f3 = (n) => n.toFixed(3);
  const order = { MISSELECT: 0, WEAK: 1, THIN: 2, OK: 3 };
  results.sort((a, b) => order[a.verdict] - order[b.verdict] || a.margin - b.margin);
  // HARD FAIL only on MISSELECT — a WRONG skill wins the ask (an authoring collision; the live fleet
  // would push the wrong procedure). WEAK (right skill wins but below the 0.62 push floor → nothing is
  // pushed, the agent proceeds skill-less) and THIN are WARNINGS: the catalog is authored correctly,
  // but the absolute score wants the cross-encoder reranker (layer 2) or a floor tune. Don't gate CI
  // on the embedder's ceiling — gate it on authors shipping two skills that steal each other's asks.
  const failHard = results.filter((r) => r.verdict === 'MISSELECT');
  const antiFail = antiResults.filter((r) => r.verdict === 'FALSE-PUSH');
  const warn = results.filter((r) => r.verdict === 'WEAK' || r.verdict === 'THIN');

  if (asJson) {
    console.log(JSON.stringify({ model: EMBED_MODEL, strong: STRONG, thinMargin: THIN_MARGIN, results, antiResults, uncovered }, null, 2));
  } else {
    console.log(`\nprobe-margin — ${withProbe.length}/${skills.length} skills with a probe · ${EMBED_MODEL} 768 · STRONG≥${STRONG} · skill-space=${asIntent ? 'INTENT (title+when-to-use)' : 'FULL (title+body)'}\n`);
    for (const r of results) {
      const icon = { MISSELECT: '🔴', WEAK: '🟠', THIN: '🟡', OK: '✓ ' }[r.verdict];
      const detail = r.verdict === 'MISSELECT'
        ? `LOST to ${r.winner} (${f3(r.winnerScore)} vs self ${f3(r.selfScore)} @rank ${r.selfRank})`
        : `self ${f3(r.selfScore)} · margin ${r.margin >= 0 ? '+' : ''}${f3(r.margin)} over ${r.runnerUp} (${f3(r.runnerUpScore)})`;
      console.log(`  ${icon} ${r.verdict.padEnd(9)} ${r.skill}`);
      console.log(`       "${r.probe}"  →  ${detail}`);
    }
    if (uncovered.length) console.log(`\n${uncovered.length} skill(s) without a probe (uncovered by this gate): ${uncovered.join(', ')}`);
    if (ANTI_PROBES.length) {
      console.log(`\nanti-probes (wrong-plane asks that must NOT strong-push a domain skill):`);
      for (const r of antiResults) {
        const icon = r.verdict === 'FALSE-PUSH' ? '🔴' : '✓ ';
        const detail = r.verdict === 'FALSE-PUSH'
          ? `FALSE-PUSH ${r.offender} (${f3(r.topScore)} ≥ ${STRONG}) — ${r.why}`
          : `top ${r.top} (${f3(r.topScore)})${r.topScore >= STRONG ? '' : ' <floor, no push'} — ${r.why}`;
        console.log(`  ${icon} "${r.ask.slice(0, 70)}…"\n       ${detail}`);
      }
    }
    const n = (v) => results.filter((r) => r.verdict === v).length;
    console.log(`\n${n('MISSELECT')} MISSELECT · ${antiFail.length} FALSE-PUSH · ${n('WEAK')} WEAK · ${n('THIN')} THIN · ${n('OK')} OK`);
    if (failHard.length) {
      console.log(`\n🔴 ${failHard.length} probe(s) MIS-SELECT — a different skill wins the ask. The live fleet pushes the WRONG procedure. Sharpen the opening or fix the colliding neighbour.`);
    } else if (warn.length) {
      console.log(`\n✓ no mis-selection — every probed skill is the TOP match for its own ask.`);
      console.log(`🟡 ${warn.length} below the 0.62 push floor (right skill, low score) — the reranker/floor-tune case, not an authoring bug.`);
    } else {
      console.log(`\n✓ every probed skill is the top strong pick for the ask it answers.`);
    }
  }

  if (failHard.length || antiFail.length) process.exit(1);
}

main().catch((err) => { console.error(`probe-margin: ${err.message}`); process.exit(2); });
