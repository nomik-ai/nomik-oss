// test:comprehend-eval — the F0 comprehension-eval HARNESS, validated deterministically (no model). It
// proves: (1) the scorer credits a perfect extraction on every axis, (2) it correctly PENALISES specific
// wrong axes (so a real-model regression would show), and (3) the labelled fixture is internally consistent.
// The real-model quality run is `pnpm genesis:score:comprehend` (non-deterministic — not a CI gate).
//
//   tsx test/comprehend-eval-test.ts

import { scoreCase, aggregate, runComprehensionEval } from '../src/modules/context/application/comprehensionEval';
import { COMPREHENSION_CASES } from './fixtures/comprehension-eval';
import type { ThreadComprehension } from '../src/modules/context/domain/comprehension';
import type { ThreadText } from '../src/modules/context/application/Comprehender';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

// A comprehender that returns scripted outputs in order (mirrors FakeComprehender, kept local + typed).
class Scripted { private i = 0; constructor(private xs: ThreadComprehension[]) {}
  async comprehend(_t: ThreadText): Promise<ThreadComprehension> { return this.xs[Math.min(this.i++, this.xs.length - 1)]; } }

(async () => {
  // 1 · a PERFECT comprehender (returns the gold labels) scores 100% on every axis.
  {
    const perfect = new Scripted(COMPREHENSION_CASES.map((c) => c.expected));
    const { result } = await runComprehensionEval(perfect, COMPREHENSION_CASES);
    ok(result.overall === 1, 'a perfect extraction scores 1.0 overall', JSON.stringify(result.byAxis));
    ok(Object.values(result.byAxis).every((v) => v === 1), 'every axis is 100% when extraction matches the gold labels');
    ok(result.n === COMPREHENSION_CASES.length, `all ${COMPREHENSION_CASES.length} labelled cases ran`);
  }

  // 2 · the scorer DISCRIMINATES — a wrong money / whose-move / missing deadline is caught.
  {
    const gold = COMPREHENSION_CASES[0].expected; // overdue invoice: money 4000 EUR, deadline set, whoseMove them
    ok(scoreCase(gold, gold).money && scoreCase(gold, gold).deadline, 'self-score: the gold case passes money + deadline');
    const wrongMoney = scoreCase(gold, { ...gold, money: { amount: 99, currency: 'EUR', direction: 'owed_to_you', what: 'x' } });
    ok(!wrongMoney.money, 'a wrong amount fails the money axis');
    const noMoney = scoreCase(gold, { ...gold, money: null });
    ok(!noMoney.money, 'a missed money fact fails the money axis');
    const wrongMove = scoreCase(gold, { ...gold, whoseMove: 'you' });
    ok(!wrongMove.whoseMove, 'a wrong whose-move fails that axis');
    const noDeadline = scoreCase(gold, { ...gold, deadlines: [] });
    ok(!noDeadline.deadline, 'a missed deadline fails the deadline axis');
    const fyi = COMPREHENSION_CASES[3].expected; // no money expected
    ok(scoreCase(fyi, fyi).money, 'correctly extracting NO money (null) passes the money axis');
    ok(!scoreCase(fyi, { ...fyi, money: { amount: 10, currency: 'USD', direction: 'owed_by_you', what: 'x' } }).money, 'hallucinating money where there is none fails');
  }

  // 3 · a deliberately-bad comprehender scores well below 1 (the gate would catch a regression).
  {
    const bad = new Scripted(COMPREHENSION_CASES.map((c) => ({ ...c.expected, money: null, deadlines: [], whoseMove: 'none' as const, commitments: [], matter: 'unrelated' })));
    const { result } = await runComprehensionEval(bad, COMPREHENSION_CASES);
    ok(result.overall < 0.7, 'a degraded extractor scores well below baseline', `overall=${result.overall.toFixed(2)}`);
  }

  // 4 · aggregate math
  ok(aggregate([{ money: true, deadline: false, whoseMove: true, commitment: true, matter: true }]).byAxis.deadline === 0, 'aggregate computes per-axis accuracy');

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
