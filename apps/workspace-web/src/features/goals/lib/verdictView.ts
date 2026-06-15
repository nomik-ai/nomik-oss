// next-UX P3 (M3) — pure presentation helpers for the 2-D close verdict (frame #f9 anno 3). Maps the
// already-graded verdict (the backend computes it; the FE only renders) to axis labels/tones + a
// one-line quadrant headline. "Shipped but no movement" (success × miss) is the blameless first-class
// quadrant. No DOM — unit-tested in verdictView.test.ts.

import type { GoalVerdict, GoalCompletion, GoalAchievement } from '../api/types'
import type { BadgeVariant } from './goalGroups'

export interface VerdictAxisMeta {
  label: string
  badge: BadgeVariant
}

const COMPLETION: Record<GoalCompletion, VerdictAxisMeta> = {
  success: { label: 'Completed', badge: 'success' },
  partial: { label: 'Partial', badge: 'warning' },
  missed: { label: 'Not completed', badge: 'outline' },
}

const ACHIEVEMENT: Record<GoalAchievement, VerdictAxisMeta> = {
  hit: { label: 'Hit target', badge: 'success' },
  miss: { label: 'No movement', badge: 'warning' },
  unmeasured: { label: 'Not measured', badge: 'secondary' },
}

export function completionMeta(c: GoalCompletion): VerdictAxisMeta {
  return COMPLETION[c] ?? { label: c, badge: 'outline' }
}

export function achievementMeta(a: GoalAchievement): VerdictAxisMeta {
  return ACHIEVEMENT[a] ?? { label: a, badge: 'secondary' }
}

/** The quadrant in one phrase. The two axes are orthogonal — "Shipped, but no movement" is a
 *  first-class, blameless verdict (not a failure). */
export function verdictHeadline(v: GoalVerdict): string {
  const { completion: c, achievement: a } = v
  if (c === 'success') {
    if (a === 'hit') return 'Win — shipped and moved the needle'
    if (a === 'miss') return 'Shipped, but no movement'
    return 'Shipped'
  }
  if (c === 'partial') {
    if (a === 'hit') return 'Partly shipped — and it moved'
    if (a === 'miss') return 'Partly shipped, no movement'
    return 'Partly shipped'
  }
  // missed
  if (a === 'hit') return 'Not completed — but the metric moved'
  return 'Not completed'
}
