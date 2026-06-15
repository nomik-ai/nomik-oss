// 🔵 APPLICATION LAYER — the needs-you READ-CACHE: a denormalized, ranked "what needs you" + the money
// rollup (owed / paid / subscriptions), computed once per sweep so the cockpit loads it INSTANTLY. Pure
// rollup (no I/O) + a store port; the Postgres adapter is infrastructure. The money wedge — the economic
// backbone — surfaces on every open, not only after a fresh live sweep.

import type { SenderProfile } from '../domain/sweep';
import type { LiveNeedsYouList } from './ComprehendNeedsYou';
import type { RelationshipPicture } from './RelationshipAccumulation';

export interface MoneyRollup { owed: number; paid: number; inplay: number; subs: number; clients: number; currency: string; }

/** Owed (money in) · paid (out) · in-play (all) · #subscriptions · #clients. Direction comes from the
 *  comprehension itself (the model read which way the money flows); the counterpart's relation role is the
 *  fallback when a thread wasn't comprehended. Amounts from the comprehended threads' money. */
export function moneyRollup(senders: readonly SenderProfile[], list: LiveNeedsYouList): MoneyRollup {
  const roleByEmail = new Map<string, string>();
  for (const s of senders) for (const e of (s.emails?.length ? s.emails : [s.email])) if (e) roleByEmail.set(e.toLowerCase(), s.relationRole);
  let owed = 0, paid = 0, inplay = 0, currency = 'EUR'; const clients = new Set<string>();
  for (const it of list.needsYou) {
    const m = it.comprehension?.money; if (!m) continue;
    inplay += m.amount; if (m.currency) currency = m.currency;
    const role = roleByEmail.get(String(it.counterpartEmail || '').toLowerCase());
    const dir = m.direction ?? (role === 'customer' ? 'owed_to_you' : role === 'vendor' ? 'owed_by_you' : undefined);
    if (dir === 'owed_to_you') { owed += m.amount; if (it.counterpartEmail) clients.add(it.counterpartEmail); }
    else if (dir === 'owed_by_you') paid += m.amount;
  }
  const subs = senders.filter((s) => s.relationRole === 'vendor').length;
  const custs = senders.filter((s) => s.relationRole === 'customer').length;
  return { owed, paid, inplay, subs, clients: clients.size || custs, currency };
}

export interface NeedsSnapshot { needsYou: unknown[]; waitingOnThem: unknown[]; money: MoneyRollup; comprehended: number; ts: number; relationships?: RelationshipPicture[]; }
export interface NeedsSnapshotStore {
  save(snapshot: NeedsSnapshot): Promise<void>;
  get(): Promise<NeedsSnapshot | null>;
}
