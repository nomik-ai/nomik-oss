// next-UX P2 (M2) — pure presentation helpers for the Goals home. Keeps the page JSX dumb:
// per-status display meta + a coarse open/closed partition (frame #f9: in-progress vs recently
// shipped), each ordered by most-recent activity.

import type { Goal, GoalStatus } from '../api/types'

export type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline' | 'success' | 'warning'

interface StatusMeta {
  label: string
  badge: BadgeVariant
  /** false ⇒ a terminal state (done/abandoned) → the "recently shipped/closed" section. */
  open: boolean
}

const STATUS: Record<GoalStatus, StatusMeta> = {
  active: { label: 'Active', badge: 'success', open: true },
  proposed: { label: 'Proposed', badge: 'secondary', open: true },
  blocked: { label: 'Blocked', badge: 'warning', open: true },
  done: { label: 'Done', badge: 'default', open: false },
  abandoned: { label: 'Abandoned', badge: 'outline', open: false },
}

// In-section ordering for the OPEN lane (proposed is split into its own lane): active before blocked.
const OPEN_ORDER: Record<GoalStatus, number> = { active: 0, proposed: 1, blocked: 2, done: 3, abandoned: 4 };

export function statusMeta(status: GoalStatus): StatusMeta {
  return STATUS[status] ?? { label: status, badge: 'outline', open: true };
}

const byRecency = (a: Goal, b: Goal) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

export interface GoalPartition {
  /** Top-level goals awaiting a human's go-ahead — the "needs your OK" lane (a goal, agent- or
   *  human-proposed, lands here until someone activates it). Surfaced ABOVE in-progress. */
  proposed: Goal[]
  open: Goal[]
  closed: Goal[]
}

/** Cents → a localized USD label for the rollup cost chip (number format follows the viewer's locale;
 *  the currency stays USD — never converted). React callers pass `fmt.ctx.locale`. */
export function formatUsdCents(cents: number, locale: string = 'en-US'): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' }).format(cents / 100);
}

/** Partition the Goals home: TOP-LEVEL goals only (sub-goals live under their parent on the HUB, so
 *  listing them here too would double-show them), split into three lanes: proposed (awaiting a human's
 *  OK), in-progress (active/blocked), and closed (done/abandoned). Each lane sorts by recency; the open
 *  lane sorts by status priority (active before blocked) then recency. */
export function partitionGoals(goals: Goal[]): GoalPartition {
  const proposed: Goal[] = [];
  const open: Goal[] = [];
  const closed: Goal[] = [];
  for (const g of goals) {
    if (g.parentGoalId !== null) continue; // a sub-goal is shown on its parent's HUB, not the home
    if (g.status === 'proposed') proposed.push(g);
    else if (statusMeta(g.status).open) open.push(g);
    else closed.push(g);
  }
  proposed.sort(byRecency);
  open.sort((a, b) => OPEN_ORDER[a.status] - OPEN_ORDER[b.status] || byRecency(a, b));
  closed.sort(byRecency);
  return { proposed, open, closed };
}
