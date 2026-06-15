// F0 comprehension quality — runs the REAL DeepSeek comprehender over the labelled fixture and reports
// per-axis extraction accuracy (money · deadline · whose-move · commitments · matter). NON-deterministic
// (a model), so this is a MANUAL harness, not a CI gate — the deterministic gate is test:comprehend-eval.
//
//   pnpm genesis:score:comprehend          # report
//   pnpm genesis:score:comprehend --gate   # also exit 1 if overall < BASELINE (local use)
//
// No DeepSeek key → it skips cleanly (exit 0), the same graceful degrade as the live path.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runComprehensionEval } from '../src/modules/context/application/comprehensionEval';
import { COMPREHENSION_CASES } from '../test/fixtures/comprehension-eval';
import { DeepSeekComprehender } from '../src/modules/context/infrastructure/DeepSeekComprehender';

const BASELINE = 0.8; // overall extraction accuracy we expect from the real model on this set

// A standalone script doesn't get the service's loaded .env — read it so the harness "just works" locally.
function loadEnv(): void {
  try {
    for (const line of readFileSync(join(__dirname, '..', '.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* no .env — fromEnv() will skip */ }
}

void (async () => {
  loadEnv();
  const comprehender = DeepSeekComprehender.fromEnv();
  if (!comprehender) { console.log('⏭  no DeepSeek key configured — skipping the real-model comprehension eval.'); process.exit(0); }

  const { per, result } = await runComprehensionEval(comprehender, COMPREHENSION_CASES);
  console.log('\n# comprehension extraction quality (real model)\n');
  for (const p of per) {
    const axes = Object.entries(p.score).map(([k, v]) => `${v ? '✓' : '✗'}${k}`).join(' ');
    console.log(`  ${axes}   ${p.name}`);
  }
  const pct = (n: number): string => `${Math.round(n * 100)}%`;
  console.log('\n  by axis:', Object.entries(result.byAxis).map(([k, v]) => `${k} ${pct(v)}`).join(' · '));
  console.log(`  overall: ${pct(result.overall)}  (baseline ${pct(BASELINE)}, n=${result.n})\n`);

  if (process.argv.includes('--gate') && result.overall < BASELINE) {
    console.error(`✗ comprehension eval ${pct(result.overall)} < baseline ${pct(BASELINE)}`);
    process.exit(1);
  }
})();
