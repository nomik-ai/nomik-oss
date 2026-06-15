#!/usr/bin/env tsx
// Locks the cross-lingual skill push-gate (MULTILINGUAL Phase 3b). Cases are the REAL bge-reranker-v2-m3
// sigmoid scores measured 2026-06-15 over the English catalog × cross-lingual queries (10-skill pool;
// only the top-2 matter to the gate, so each case lists [top, secondBest, ...rest]).
// Pure unit test. Usage: tsx test/skill-margin-gate-test.ts

import { selectGoverningByMargin } from '../src/modules/knowledge/domain/skillMarginGate';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};
// Each: label, scores (index 0 is the EXPECTED governing skill where relevant), expected index (-1 = abstain).
const CASES: Array<[string, number[], number]> = [
  // — relevant cross-lingual matches: top dominates → push index 0 —
  ['zh chase (0.895 vs 0.121)', [0.895, 0.121, 0.02, 0.01], 0],
  ['ar chase (0.305 vs 0.022)', [0.305, 0.022, 0.01, 0.0], 0],
  ['ja invoice (0.453 vs 0.025)', [0.453, 0.025, 0.01, 0.0], 0],
  ['fr invoice (0.393 vs 0.002)', [0.393, 0.002, 0.001, 0.0], 0],
  ['zh dupes (0.958 vs 0.006)', [0.958, 0.006, 0.001, 0.0], 0],
  ['fr gdpr (0.192 vs 0.001)', [0.192, 0.001, 0.0, 0.0], 0],
  // — abstention: no dominant top OR all near-zero → -1 —
  ['ja weather (0.000 ~ 0.000)', [0.0004, 0.0003, 0.0002], -1],
  ['ru quantum (0.000 ~ 0.000)', [0.0006, 0.0004, 0.0003], -1],
  ['zh joke (0.016 vs 0.011, 1.5×)', [0.016, 0.011, 0.009], -1],
  ['en meaning-of-life (~0)', [0.0005, 0.0002, 0.0001], -1],
  // — weak-but-correct match below the noise floor → correctly NOT pushed (the validated 1 "miss") —
  ['ru weak inbox (0.001 vs 0.001)', [0.001, 0.001, 0.0008], -1],
  // — crowded full-catalog: a strong top with a near-neighbor runner-up pushes via HIGH_ABS (≥0.3),
  //   even though the 5.6× margin alone is borderline — the fix for the 34-skill catalog —
  ['crowded strong (0.89 vs 0.16)', [0.89, 0.16, 0.07], 0],
  // — sub-highAbs but dominant → push via the margin (≥2×) —
  ['margin-only (0.25 vs 0.02, 12×)', [0.25, 0.02, 0.01], 0],
  // — ambiguous: below HIGH_ABS (0.3) AND below the 2× margin → abstain (avoid over-push) —
  ['ambiguous (0.20 vs 0.13, 1.5×)', [0.20, 0.13, 0.05], -1],
  // — sole candidate that clears the floor governs —
  ['sole candidate (0.40)', [0.40], 0],
  ['empty', [], -1],
];

console.log('skill-margin-gate — cross-lingual push gate (relative dominance, language-invariant)\n');
for (const [label, scores, expected] of CASES) {
  const got = selectGoverningByMargin(scores);
  check(`${label} → ${got === -1 ? 'ABSTAIN' : `push[${got}]`}`, got === expected, `got ${got}, expected ${expected}`);
}
if (failures > 0) { console.error(`\n❌ skill-margin-gate FAILED: ${failures}`); process.exit(1); }
console.log('\n✅ relative-margin gate holds: dominant cross-lingual match pushes; weak/ambiguous/irrelevant abstains');
