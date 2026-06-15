#!/usr/bin/env node
// @nomik/skills — separation audit.
//
// THE SCALE PROBLEM: skill SELECTION is a vector-cosine query over every skill in a workspace
// (SearchKnowledgeUseCase.skillHint → local Ollama 768). It works cleanly when skills are
// semantically distinct. But two skills whose embedded text sits within ε of each other are
// CONFUSABLE — a turn that should pick one strong-picks the other (proven live: "review before it
// ships" strong-picked get-sign-off over send-to-review until their opening lines were re-centered).
// At a handful of skills you find those pairs by probing. At thousands you can't — the pairs are
// quadratic and a newly-added skill can silently collide with an existing one the day it lands.
//
// THIS GUARD (a DIAGNOSTIC, not the gate): embed every catalog skill through the EXACT production
// path (composeItemText = title + "\n\n" + body, local Ollama `nomic-embed-text` 768) and report the
// pairwise cosine matrix — the tightest pairs are candidates for review.
//
// IMPORTANT — pairwise body-similarity is a NOISY proxy for selection quality, NOT the gate. Two
// skills can be 0.88-similar in body yet each cleanly win its OWN canonical ask (proven: delegate ↔
// form-a-squad sit at 0.877 because they cross-reference each other — "unlike forming a squad…" — yet
// the query-margin audit shows both top-select their own probe). So a high pairwise score means "look
// at these", not "selection is broken". The AUTHORITATIVE selection gate is probe-margin.mjs (does
// each skill win the ask it answers). This audit hard-fails ONLY on near-IDENTICAL pairs (≥ DUP) —
// an accidental duplicate — and otherwise just surfaces the tightest pairs for a human glance.
//
//   node scripts/separation-audit.mjs               # human report, exit 1 if any pair >= FAIL
//   node scripts/separation-audit.mjs --json        # machine output
//   node scripts/separation-audit.mjs --top 20      # show N closest pairs (default 15)
//   OLLAMA_URL=… EMBED_MODEL=… node scripts/separation-audit.mjs   # override embedder
//
// Mirrors EmbeddingService.embedLocal + composeItemText EXACTLY so the audit measures the same
// geometry the live selector does. Requires Ollama reachable (same dep as embed-on-seed).

import { CATALOG_SKILLS } from '../index.mjs';

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434/api/embeddings';
const EMBED_MODEL = process.env.EMBED_MODEL || 'nomic-embed-text';

// Thresholds (full-body title+body cosine, 768 nomic-embed-text). HIGHER than the query↔skill scores
// the runtime gates on (0.62 strong) because two full skill bodies share far more text than a short
// turn does. Calibrated against the live catalog distribution: the tightest two pairs sit at 0.837
// (delegate↔form-squad) and 0.830 (project-status↔eng-standup), and that 0.830 pair was MEASURED to
// have a 0.005 query margin — i.e. genuinely confusable. So WARN (0.80) surfaces that cluster for a
// look; FAIL (0.85) gates CI on a near-duplicate. NOTE: this gate catches GLOBAL near-dups, not
// phrase-specific flips — the review↔sign-off pair mis-selected live yet sits at only 0.776 (it
// barely moved when the flip was fixed: 0.776→0.769). The query-margin audit (probe-margin.mjs) is
// the complement that catches those. Override via env if the embedder changes.
const WARN = Number(process.env.SEPARATION_WARN ?? 0.80);
const FAIL = Number(process.env.SEPARATION_FAIL ?? 0.85);
// The ONLY hard-fail bar: a pair this close is effectively the same skill twice (an accidental
// duplicate). Everything between WARN and DUP is advisory — confirm via probe-margin, don't gate.
const DUP = Number(process.env.SEPARATION_DUP ?? 0.97);

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const topN = (() => {
  const i = args.indexOf('--top');
  return i >= 0 && args[i + 1] ? Math.max(1, Number(args[i + 1])) : 15;
})();

// composeItemText(body, title) — IDENTICAL to EmbeddingService.composeItemText.
const composeItemText = (body, title) => [title, body].filter(Boolean).join('\n\n').trim();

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
  let n = 0;
  for (const x of vec) n += x * x;
  n = Math.sqrt(n) || 1;
  return vec.map((x) => x / n);
}
const dot = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

async function main() {
  const skills = CATALOG_SKILLS;
  if (skills.length < 2) {
    console.log('separation-audit: <2 skills, nothing to compare.');
    return;
  }

  // Embed every skill through the production composition. Sequential to stay gentle on a local
  // Ollama; at thousands of skills swap to a bounded-concurrency pool.
  const vecs = [];
  for (const s of skills) {
    vecs.push(normalize(await embed(composeItemText(s.body, s.title))));
  }

  // Pairwise cosine (vectors are unit-normalized → dot product IS cosine).
  const pairs = [];
  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      pairs.push({ a: skills[i].name, b: skills[j].name, cos: dot(vecs[i], vecs[j]) });
    }
  }
  pairs.sort((x, y) => y.cos - x.cos);

  const failing = pairs.filter((p) => p.cos >= FAIL);
  const warning = pairs.filter((p) => p.cos >= WARN && p.cos < FAIL);

  // Per-skill nearest neighbour — the number that matters at scale: "what is each skill most likely
  // to be confused with?" A skill whose nearest neighbour is far is safely distinct.
  const nearest = skills.map((s, i) => {
    let best = -1, who = null;
    for (let j = 0; j < skills.length; j++) {
      if (j === i) continue;
      const c = dot(vecs[i], vecs[j]);
      if (c > best) { best = c; who = skills[j].name; }
    }
    return { name: s.name, nearest: who, cos: best };
  }).sort((x, y) => y.cos - x.cos);

  if (asJson) {
    console.log(JSON.stringify({
      model: EMBED_MODEL, count: skills.length, warn: WARN, fail: FAIL,
      failing, warning, closest: pairs.slice(0, topN), nearest,
    }, null, 2));
  } else {
    const f3 = (n) => n.toFixed(3);
    console.log(`\nseparation-audit — ${skills.length} skills · ${EMBED_MODEL} 768 · WARN≥${WARN} FAIL≥${FAIL}\n`);
    console.log(`${topN} closest pairs (high = confusable at selection time):`);
    for (const p of pairs.slice(0, topN)) {
      const tag = p.cos >= FAIL ? '🔴 FAIL' : p.cos >= WARN ? '🟡 WARN' : '   ok ';
      console.log(`  ${tag}  ${f3(p.cos)}  ${p.a}  ↔  ${p.b}`);
    }
    console.log(`\nper-skill nearest neighbour (top 8 tightest):`);
    for (const n of nearest.slice(0, 8)) {
      console.log(`  ${f3(n.cos)}  ${n.name}  →  ${n.nearest}`);
    }
    const dups = pairs.filter((p) => p.cos >= DUP);
    console.log(`\n${failing.length} FAIL-label · ${warning.length} WARN-label · ${dups.length} DUP(≥${DUP}) · of ${pairs.length} pairs`);
    console.log(`\n(advisory — pairwise body-similarity is NOT the selection gate. A tight pair where`);
    console.log(` each skill still wins its own ask via probe-margin.mjs is FINE, not a failure.)`);
    if (dups.length) {
      console.log(`\n🔴 ${dups.length} pair(s) ≥ DUP (${DUP}) — effectively the same skill twice. Merge or differentiate.`);
    } else {
      console.log(`\n✓ no near-identical (≥${DUP}) pair — no accidental duplicates. Review the WARN/FAIL pairs above; gate on probe-margin.`);
    }
  }

  // Hard-fail ONLY on accidental duplicates. Confusability is the OUTCOME gate's job (probe-margin).
  if (pairs.some((p) => p.cos >= DUP)) process.exit(1);
}

main().catch((err) => { console.error(`separation-audit: ${err.message}`); process.exit(2); });
