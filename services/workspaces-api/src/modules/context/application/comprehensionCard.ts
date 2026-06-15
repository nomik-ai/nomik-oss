// 🔵 APPLICATION LAYER — P3: map a comprehended needs-you item → the DISPLAY card the app renders. Pure
// (no I/O): the structural intent (who/ball/idle) + the frontier comprehension (who-is-who, matter, money,
// deadlines, evidence) folded into one owner-oriented, CITED shape. The counterpart falls back to the
// structural counterpart when the model omits it; money is formatted with its direction. The FE renders
// this shape; the gate asserts it carries participants + the EXTERNAL counterpart (never the spouse).

import type { ThreadComprehension, Participant } from '../domain/comprehension';
import type { LiveNeedsYouItem } from './ComprehendNeedsYou';

export interface ComprehensionCard {
  threadId: string;
  headline: string;
  matter: string;
  summary: string;
  counterpart: { name: string; role?: string };
  participants: Participant[];
  whoseMove: ThreadComprehension['whoseMove'];
  ballInCourt: 'you' | 'them';
  idleDays: number;
  money: ThreadComprehension['money'];
  moneyLabel: string | null;
  deadlines: ThreadComprehension['deadlines'];
  commitments: ThreadComprehension['commitments'];
  openQuestions: string[];
  suggestedNextAction: ThreadComprehension['suggestedNextAction'];
  evidence: ThreadComprehension['evidence'];
}

/** Format money oriented around the owner — "MUR 45,000 · owed to you · deposit". null when no money. */
export function moneyLabel(money: ThreadComprehension['money']): string | null {
  if (!money) return null;
  const dir = money.direction === 'owed_to_you' ? 'owed to you' : 'you owe';
  return `${money.currency} ${money.amount.toLocaleString('en-US')} · ${dir}${money.what ? ` · ${money.what}` : ''}`;
}

/** Fold a comprehended needs-you item into its display card. Returns null for a structural-only item
 *  (no frontier read yet) — the surface shows those with the plain structural row, not a rich card. */
export function toComprehensionCard(item: LiveNeedsYouItem): ComprehensionCard | null {
  const c = item.comprehension;
  if (!c) return null;
  return {
    threadId: item.threadId,
    headline: c.headline || item.subject,
    matter: c.matter,
    summary: c.summary,
    counterpart: c.counterpart ?? { name: item.counterpartName },
    participants: c.participants ?? [],
    whoseMove: c.whoseMove,
    ballInCourt: item.ballInCourt,
    idleDays: item.idleDays,
    money: c.money,
    moneyLabel: moneyLabel(c.money),
    deadlines: c.deadlines ?? [],
    commitments: c.commitments ?? [],
    openQuestions: c.openQuestions ?? [],
    suggestedNextAction: c.suggestedNextAction,
    evidence: c.evidence ?? [],
  };
}
