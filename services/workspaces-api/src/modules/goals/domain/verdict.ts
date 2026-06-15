// 🟢 DOMAIN LAYER — the 2-D verdict grader (next-UX P3). PURE: no pg / express / clock. The verdict
// is SERVER-COMPUTED at close — the client only supplies the outcome (done/abandoned) + an optional
// note; completion is graded from the board evidence, achievement is platform-read. Unit-tested in
// test/goal-verdict-test.ts.

import type { GoalCompletion, GoalAchievement, GoalVerdict } from './types';

/** COMPLETION = did we do the work? Graded from the close decision + board evidence:
 *   - abandoned            → 'missed'
 *   - done, all tasks done → 'success' (or no tracked tasks: trust the human's "done")
 *   - done, some remaining → 'partial' (blameless — shipped part of it)
 *  Independent of achievement: a goal can be fully completed yet miss its metric, and vice-versa. */
export function computeCompletion(outcome: 'done' | 'abandoned', shipped: { done: number; total: number }): GoalCompletion {
  if (outcome === 'abandoned') return 'missed';
  if (shipped.total === 0 || shipped.done >= shipped.total) return 'success';
  return 'partial';
}

export interface GradeVerdictInput {
  readonly outcome: 'done' | 'abandoned';
  readonly shipped: { done: number; total: number };
  /** Platform-read — never client-asserted. 'unmeasured' until a goal metric connector is bound. */
  readonly achievement: GoalAchievement;
  readonly metric?: GoalVerdict['metric'];
  readonly note?: string | null;
}

/** Assemble the 2-D verdict. completion is graded here; achievement is passed in already platform-read
 *  (the caller is the only place allowed to source it). */
export function gradeVerdict(input: GradeVerdictInput): GoalVerdict {
  return {
    completion: computeCompletion(input.outcome, input.shipped),
    achievement: input.achievement,
    shipped: { done: input.shipped.done, total: input.shipped.total },
    metric: input.metric ?? null,
    note: input.note ?? null,
  };
}
