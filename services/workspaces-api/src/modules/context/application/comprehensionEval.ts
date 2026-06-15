// 🔵 APPLICATION LAYER — F0 for the FRONTIER tier: score how well a comprehender extracts the facts that
// move the picture (money · deadline · whose-move · commitments · matter) against a labelled thread set.
// Pure scoring (no model, no I/O) so it's shared by BOTH the deterministic gate (a fake comprehender
// validates the harness + the projection) AND the manual quality run against the real DeepSeek model.

import type { ThreadComprehension } from '../domain/comprehension';
import type { ThreadText } from './Comprehender';

export interface EvalCase { name: string; thread: ThreadText; expected: ThreadComprehension; }
export interface AxisScore { money: boolean; deadline: boolean; whoseMove: boolean; commitment: boolean; matter: boolean; }
const AXES: (keyof AxisScore)[] = ['money', 'deadline', 'whoseMove', 'commitment', 'matter'];

/** Score ONE extraction against its gold label — per axis, lenient where lenience is honest (a deadline is
 *  present-or-not, not a string match; matter matches on any salient gold word; an extra commitment is fine). */
export function scoreCase(expected: ThreadComprehension, got: ThreadComprehension): AxisScore {
  const money = expected.money
    ? !!got.money && got.money.amount === expected.money.amount && got.money.currency.toUpperCase() === expected.money.currency.toUpperCase()
    : got.money === null;
  const deadline = (expected.deadlines.length > 0) === (got.deadlines.length > 0);
  const whoseMove = got.whoseMove === expected.whoseMove;
  const commitment = expected.commitments.length > 0 ? got.commitments.length > 0 : true;
  const hay = `${got.matter} ${got.summary}`.toLowerCase();
  const goldWords = expected.matter.toLowerCase().split(/[^a-z0-9à-ÿ]+/).filter((w) => w.length > 3);
  const matter = goldWords.length === 0 || goldWords.some((w) => hay.includes(w));
  return { money, deadline, whoseMove, commitment, matter };
}

export interface EvalResult { byAxis: Record<keyof AxisScore, number>; overall: number; n: number; }

export function aggregate(scores: AxisScore[]): EvalResult {
  const byAxis = {} as Record<keyof AxisScore, number>;
  let total = 0;
  for (const a of AXES) { const hits = scores.filter((s) => s[a]).length; byAxis[a] = scores.length ? hits / scores.length : 1; total += byAxis[a]; }
  return { byAxis, overall: AXES.length ? total / AXES.length : 1, n: scores.length };
}

export interface PerCase { name: string; got: ThreadComprehension; score: AxisScore; }

/** Run a comprehender over the labelled set and score each extraction. The comprehender is injected — the
 *  gate passes a fake; the manual harness passes DeepSeekComprehender.fromEnv(). */
export async function runComprehensionEval(
  comprehender: { comprehend: (t: ThreadText) => Promise<ThreadComprehension> },
  cases: readonly EvalCase[],
): Promise<{ per: PerCase[]; result: EvalResult }> {
  const per: PerCase[] = [];
  for (const c of cases) {
    const got = await comprehender.comprehend(c.thread);
    per.push({ name: c.name, got, score: scoreCase(c.expected, got) });
  }
  return { per, result: aggregate(per.map((p) => p.score)) };
}
