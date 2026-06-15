// MULTILINGUAL Phase 3b — BGE-M3 cosine-floor calibration (pure: recorded fixtures × golden labels).
//
// Mirrors how the nomic-768 floor was derived ("relevant >= 0.570, irrelevant <= 0.534 → 0.55"): it
// computes the real bge-m3 cosine between every golden QUERY and every seed ITEM, buckets each pair
// as RELEVANT (the item is in that query's expected_item_keys) or IRRELEVANT (everything else in the
// corpus, incl. abstention-scenario queries which have NO relevant item), and reports the separation
// so the operator sets KNOWLEDGE_SIM_FLOOR_1024 (per-space abstention floor) + the skill STRONG/
// DISCOVERY floors in the gap. No DB, no network — reads the fixtures the eval `record` mode wrote.
//
//   1) record real bge-m3 fixtures (needs Ollama + `ollama pull bge-m3`):
//        EVAL_EMBED=record KNOWLEDGE_EMBEDDER=bge-m3 EVAL_FIXTURES=…/fixtures/embeddings.m3.json \
//          pnpm run test:retrieval-eval
//   2) calibrate:
//        EVAL_FIXTURES=…/fixtures/embeddings.m3.json pnpm run calibrate:m3-floor

import { readFileSync, existsSync } from 'node:fs';
import { loadGoldenSet, findGoldenDir } from './scenarios';
import { sha256 } from './embed';
import { composeItemText } from '../infrastructure/EmbeddingService';

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom ? dot / denom : 0;
}

function pct(xs: number[], p: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
}

function main() {
  const path = process.env.EVAL_FIXTURES || `${findGoldenDir()}/../fixtures/embeddings.m3.json`;
  if (!existsSync(path)) {
    console.error(`no fixtures at ${path} — record bge-m3 fixtures first (see header).`);
    process.exit(1);
  }
  const fx: Record<string, number[]> = JSON.parse(readFileSync(path, 'utf8'));
  const vec = (text: string): number[] | null => fx[sha256(text)] ?? null;

  const scenarios = loadGoldenSet();
  // Every seed item in the corpus (they all co-exist in one eval workspace) keyed by global key.
  const corpus: Array<{ gkey: string; v: number[]; isSkill: boolean }> = [];
  for (const s of scenarios) {
    for (const it of s.seedItems) {
      const v = vec(composeItemText(it.body, it.title));
      if (v) corpus.push({ gkey: `${s.id}::${it.key}`, v, isSkill: it.type === 'skill' });
    }
  }
  if (!corpus.length) { console.error('no seed vectors resolved from fixtures — re-record with these golden files.'); process.exit(1); }
  const dims = corpus[0].v.length;

  const relevant: number[] = [];
  const irrelevant: number[] = [];
  const relevantSkill: number[] = [];
  const irrelevantSkill: number[] = [];
  let queries = 0, missingQ = 0;

  for (const s of scenarios) {
    for (const q of s.queries) {
      const qv = vec(q.q);
      if (!qv) { missingQ++; continue; }
      queries++;
      const expected = new Set(q.expectedItemKeys.map((k) => `${s.id}::${k}`));
      for (const item of corpus) {
        const c = cosine(qv, item.v);
        if (expected.has(item.gkey)) { relevant.push(c); if (item.isSkill) relevantSkill.push(c); }
        else { irrelevant.push(c); if (item.isSkill) irrelevantSkill.push(c); }
      }
    }
  }

  const minRel = Math.min(...relevant);
  const maxIrr = Math.max(...irrelevant);
  const fmt = (n: number) => (Number.isFinite(n) ? n.toFixed(3) : 'n/a');

  console.log(`\n──────── bge-m3 floor calibration (${dims}-d) ────────`);
  console.log(`fixtures: ${path}`);
  console.log(`corpus: ${corpus.length} items · scored ${queries} queries${missingQ ? ` (${missingQ} missing query vectors)` : ''}`);
  console.log(`\nRELEVANT cosine (query↔expected item):   n=${relevant.length}  min ${fmt(minRel)}  p10 ${fmt(pct(relevant, 10))}  median ${fmt(pct(relevant, 50))}  max ${fmt(Math.max(...relevant))}`);
  console.log(`IRRELEVANT cosine (query↔other items):   n=${irrelevant.length}  min ${fmt(Math.min(...irrelevant))}  median ${fmt(pct(irrelevant, 50))}  p90 ${fmt(pct(irrelevant, 90))}  max ${fmt(maxIrr)}`);

  const gap = minRel - maxIrr;
  console.log(`\nseparation: min(relevant) ${fmt(minRel)}  −  max(irrelevant) ${fmt(maxIrr)}  =  ${fmt(gap)}`);
  if (gap > 0) {
    const floor = +(maxIrr + gap / 2).toFixed(2);
    console.log(`✅ clean gap. SUGGESTED KNOWLEDGE_SIM_FLOOR_1024 = ${floor}  (midpoint; keeps every relevant, drops every irrelevant)`);
    // skill floors: STRONG must pass a genuine governing match; DISCOVERY a touch lower for "worth mentioning".
    const strong = +(Math.max(maxIrr + gap / 2, pct(relevant, 10) - 0.01)).toFixed(2);
    const discovery = +(strong - 0.02).toFixed(2);
    console.log(`   skills-context (bge-m3): SEMANTIC_STRONG_FLOOR ≈ ${strong} · SEMANTIC_DISCOVERY_FLOOR ≈ ${discovery}`);
  } else {
    const floor = +(((minRel + maxIrr) / 2)).toFixed(2);
    console.log(`⚠️  overlap (some irrelevant scores ≥ some relevant). SUGGESTED KNOWLEDGE_SIM_FLOOR_1024 = ${floor}`);
    console.log(`   (midpoint trades a little recall for abstention; inspect per-query margins below.)`);
  }
  if (relevantSkill.length) {
    console.log(`\nskill-typed pairs: relevant min ${fmt(Math.min(...relevantSkill))} · irrelevant max ${fmt(Math.max(...irrelevantSkill))}`);
  } else {
    console.log(`\n(no type='skill' golden items — skill floors derived from the general relevant distribution above; add skill-selection golden cases to tighten.)`);
  }
  console.log('');
}

main();
