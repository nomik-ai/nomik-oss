// 🔵 APPLICATION LAYER — P3/H the accumulation moat: assemble the threads that share the SAME counterpart
// into ONE coherent relationship picture, deduped across threads. A working life is a web — the same debt
// discussed in three threads is ONE debt, not three. Pure fold (no I/O, no model): it reduces the
// per-thread comprehensions already in hand into a per-counterpart digest that SHARPENS with every new
// email (recomputed each sweep, persisted in the read-cache). The model-written relationship narrative + a
// confirmable graph fact are a later, heavier layer; this is the lean, deterministic core.

import type { LiveNeedsYouItem } from './ComprehendNeedsYou';

export interface RelationshipMoney { currency: string; direction: 'owed_to_you' | 'owed_by_you'; amount: number }

export interface RelationshipPicture {
  counterpartEmail: string;
  counterpartName: string;
  role: string | null;          // the counterpart's role, from the most recent comprehension that named it
  threadCount: number;          // how many comprehended threads with this counterpart
  latestSummary: string;        // the freshest thread's summary (already model-written; never a template)
  openMoney: RelationshipMoney[];               // distinct amounts (deduped across threads — one debt, once)
  deadlines: { date: string; what: string }[];  // merged, deduped
  commitments: { who: string; what: string }[]; // merged, deduped
  synthesis?: string;                            // H/SOTA — the model-written cross-thread "where this stands" line
}

const norm = (s: string): string => s.trim().toLowerCase();

/** Group the COMPREHENDED items by external counterpart and fold each group (≥2 threads) into one picture.
 *  Items without a comprehension are ignored; a single-thread counterpart needs no cross-thread assembly. */
export function accumulateRelationships(items: readonly LiveNeedsYouItem[]): RelationshipPicture[] {
  const groups = new Map<string, LiveNeedsYouItem[]>();
  for (const it of items) {
    if (!it.comprehension || !it.counterpartEmail) continue;
    const k = norm(it.counterpartEmail);
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(it);
  }

  const out: RelationshipPicture[] = [];
  for (const [email, group] of groups) {
    if (group.length < 2) continue; // one thread is not yet a "relationship picture"
    const byRecent = [...group].sort((a, b) => a.idleDays - b.idleDays); // freshest first
    const latest = byRecent[0];

    const money = new Map<string, RelationshipMoney>();
    const deadlines = new Map<string, { date: string; what: string }>();
    const commitments = new Map<string, { who: string; what: string }>();
    let role: string | null = null;
    for (const it of byRecent) {
      const c = it.comprehension!;
      if (!role && c.counterpart?.role) role = c.counterpart.role;
      if (c.money) money.set(`${c.money.amount}|${c.money.currency}|${c.money.direction}`, { amount: c.money.amount, currency: c.money.currency, direction: c.money.direction });
      for (const d of c.deadlines ?? []) deadlines.set(`${norm(d.date)}|${norm(d.what)}`, d);
      for (const cm of c.commitments ?? []) commitments.set(`${norm(cm.who)}|${norm(cm.what)}`, { who: cm.who, what: cm.what });
    }

    out.push({
      counterpartEmail: email,
      counterpartName: latest.counterpartName,
      role,
      threadCount: group.length,
      latestSummary: latest.comprehension!.summary,
      openMoney: [...money.values()],
      deadlines: [...deadlines.values()],
      commitments: [...commitments.values()],
    });
  }
  return out.sort((a, b) => b.threadCount - a.threadCount);
}

/** A DATA-derived one-line relationship label (counts + amounts are facts, the latest summary is the
 *  model's fresh sentence — never a static template). "4 threads · MUR 45,000 owed to you · 2 deadlines". */
export function relationshipLine(p: RelationshipPicture): string {
  const parts = [`${p.threadCount} threads`];
  for (const m of p.openMoney) parts.push(`${m.currency} ${m.amount.toLocaleString('en-US')} ${m.direction === 'owed_to_you' ? 'owed to you' : 'you owe'}`);
  if (p.deadlines.length) parts.push(`${p.deadlines.length} deadline${p.deadlines.length === 1 ? '' : 's'}`);
  if (p.commitments.length) parts.push(`${p.commitments.length} open commitment${p.commitments.length === 1 ? '' : 's'}`);
  return parts.join(' · ');
}
