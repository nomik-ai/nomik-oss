// 🔵 APPLICATION LAYER — P3 LIVE: comprehend the DISTILLED needs-you set, then re-rank by what each
// thread is ABOUT. The hinge: a cheap structural rank picks the top-N where the ball is on the owner →
// only those few are body-read + comprehended. A persistent CACHE (the ComprehensionStore) means a
// thread already read is never read again (the doc's cost hinge). Port-injected (fetchText + comprehender
// + store) so it is hermetic. Keyless/failed comprehension degrades to structural-only.

import { ThreadComprehensionSchema, type ThreadComprehension } from '../domain/comprehension';
import { claimsOf, pruneUnsupported } from '../domain/verification';
import type { Comprehender, ThreadText } from './Comprehender';
import type { Verifier } from './Verifier';
import { accumulateRelationships, type RelationshipPicture } from './RelationshipAccumulation';
import { toSemanticAxes } from './Comprehender';
import { comprehendThreads } from './ComprehendThreads';
import { classifyThreadIntents, rankNeedsYou, type ThreadInput, type ThreadIntent } from './ThreadIntent';

export interface StoredComprehension { comprehension: ThreadComprehension; status: 'proposed' | 'confirmed' | 'dismissed'; }

/** Durable, confirmable cache of frontier reads — one row per thread (PostgresComprehensionStore). */
export interface ComprehensionStore {
  getMany(threadIds: string[]): Promise<Map<string, StoredComprehension>>;
  upsert(input: { threadId: string; counterpartEmail?: string; comprehension: ThreadComprehension; model?: string }): Promise<void>;
}

export interface LiveNeedsYouItem extends ThreadIntent {
  comprehension?: ThreadComprehension; // fresh summary + structured facts, when the thread was read
}
export interface LiveNeedsYouList {
  needsYou: LiveNeedsYouItem[];
  admin: LiveNeedsYouItem[];
  waitingOnThem: LiveNeedsYouItem[];
  comprehended: number; // how many of the distilled set carry a comprehension (cached + fresh)
  fresh: number;        // how many were newly read this call (the rest came from the cache)
  relationships: RelationshipPicture[]; // H — per-counterpart cross-thread digests (≥2 comprehended threads)
}

export async function comprehendNeedsYou(args: {
  threads: ThreadInput[];
  owner: string;
  now: number;
  fetchText: (threadId: string) => Promise<ThreadText>;
  comprehender: Comprehender | null;
  /** G — the cheap refute pass over money/deadline/commitment claims; omitted → no verification (facts
   *  surface unverified, the prior behavior). */
  verifier?: Verifier | null;
  store?: ComprehensionStore;
  /** Called once per FRESH comprehension (never on a cache hit) — the seam that projects the facts onto
   *  the counterpart entity in the graph (the web). Injected so the use case stays hermetic. */
  onComprehended?: (input: { threadId: string; counterpartEmail?: string; comprehension: ThreadComprehension }) => Promise<void>;
  isHuman?: (email: string) => boolean;
  /** Business-value salience (customer / you-invoiced / vendor) — lifts a VALUABLE thread into the
   *  distilled set even when it has gone quiet, so a high-stakes dormant conversation still gets read (Q5). */
  salienceOf?: (email: string) => number;
  /** Owner-side predicate (owner + aliases + household) — so the counterpart/ball is the EXTERNAL party,
   *  never the owner's spouse (the split-brain fix). Omitted → exact-email owner (back-compat). */
  isOwnSide?: (email: string, name?: string) => boolean;
  topN?: number;
  concurrency?: number;
}): Promise<LiveNeedsYouList> {
  const { threads, owner, now, fetchText, comprehender, verifier, store, onComprehended, isHuman, salienceOf, isOwnSide, topN = 8, concurrency = 4 } = args;

  // 1 · structural rank (free, value-weighted) → 2 · the distilled set: top-N where the ball is on the
  //     owner — ranked by priority, so a valuable-but-dormant thread outranks a trivial recent one.
  const distilled = classifyThreadIntents(threads, owner, now, { isHuman, salienceOf, isOwnSide })
    .filter((t) => t.ballInCourt === 'you')
    .slice(0, Math.max(0, topN));

  // 3a · CACHE — a thread already comprehended is never re-read (cost hinge); skip dismissed ones. A cached
  //     row that no longer matches the CURRENT schema (the shape evolved) is treated as a miss and re-read —
  //     the cache is self-healing across schema changes, never serving a stale, half-empty comprehension.
  const byThread = new Map<string, ThreadComprehension>();
  const cached = store ? await store.getMany(distilled.map((t) => t.threadId)) : new Map<string, StoredComprehension>();
  for (const [id, s] of cached) if (s.status !== 'dismissed' && ThreadComprehensionSchema.safeParse(s.comprehension).success) byThread.set(id, s.comprehension);

  // 3b · frontier read only the MISSES (graceful per-thread), and persist each.
  let fresh = 0;
  if (comprehender) {
    const misses = distilled.filter((t) => !byThread.has(t.threadId));
    const texts = await Promise.all(misses.map(async (t) => {
      try { return { threadId: t.threadId, ...(await fetchText(t.threadId)) }; } catch { return null; }
    }));
    const ready = texts.filter((x): x is { threadId: string } & ThreadText => !!x && x.messages.length > 0);
    const textByThread = new Map(ready.map((r) => [r.threadId, r as ThreadText]));
    for (const c of await comprehendThreads(comprehender, ready, { concurrency })) {
      // G · adversarial verify — before a high-stakes fact (money/deadline/commitment) is cached, projected
      // or surfaced, a cheap refute pass re-checks it against the thread text; an unsupported claim is dropped.
      let comprehension = c.comprehension;
      const claims = verifier ? claimsOf(comprehension) : [];
      if (verifier && claims.length > 0) {
        const text = textByThread.get(c.threadId);
        if (text) comprehension = pruneUnsupported(comprehension, await verifier.verify({ thread: text, claims }));
      }
      byThread.set(c.threadId, comprehension);
      fresh += 1;
      const counterpartEmail = misses.find((m) => m.threadId === c.threadId)?.counterpartEmail;
      if (store) await store.upsert({ threadId: c.threadId, counterpartEmail, comprehension, model: 'deepseek' });
      if (onComprehended) await onComprehended({ threadId: c.threadId, counterpartEmail, comprehension });
    }
  }

  // 4 · RE-rank with the comprehension-derived semantics; 5 · attach the fresh summary; split.
  const semantics = Object.fromEntries([...byThread].map(([id, c]) => [id, toSemanticAxes(c)]));
  const ranked = rankNeedsYou(classifyThreadIntents(threads, owner, now, { isHuman, semantics, salienceOf, isOwnSide }));
  const attach = (t: ThreadIntent): LiveNeedsYouItem => ({ ...t, comprehension: byThread.get(t.threadId) });
  const needsYou = ranked.needsYou.map(attach);
  const admin = ranked.admin.map(attach);
  const waitingOnThem = ranked.waitingOnThem.map(attach);
  return {
    needsYou, admin, waitingOnThem,
    comprehended: byThread.size,
    fresh,
    // H — fold every comprehended thread (whichever bucket) into per-counterpart relationship pictures.
    relationships: accumulateRelationships([...needsYou, ...admin, ...waitingOnThem]),
  };
}

export interface ComprehensionEdge {
  subjectRecord: string;
  predicate: string;
  value?: string;        // attribute edges (summary/money/deadline/commitment)
  objectRecord?: string; // relationship edges (mentions → another entity)
  provenance: { sphere: 'inbound'; trust: 'known'; messageId: string };
  confidence: number;
  status: 'proposed';
  principalId: string | null;
  single?: boolean;      // single-valued (relationship_summary) → supersede the prior, don't accumulate
  observedAt?: number;   // for single-valued supersession ordering (the relationship fact refreshes each sweep)
}

/** Project a comprehension onto its counterpart entity as PROPOSED, provenanced graph facts — so the
 *  money/deadline/commitments/summary join the ONE web (Q6) and flow through project() ("show your work":
 *  every fact carries the thread it came from). Pure; the caller resolves the entity + writes the edges. */
export function comprehensionEdges(c: ThreadComprehension, recordId: string, ownerPrincipalId: string | null, threadId: string): ComprehensionEdge[] {
  const prov = { sphere: 'inbound' as const, trust: 'known' as const, messageId: threadId };
  const edges: ComprehensionEdge[] = [];
  const add = (predicate: string, value: string, confidence: number): void => {
    edges.push({ subjectRecord: recordId, predicate, value, provenance: prov, confidence, status: 'proposed', principalId: ownerPrincipalId });
  };
  if (c.summary) add('thread_summary', c.summary, 0.6);
  if (c.money) add('open_amount', `${c.money.currency} ${c.money.amount} · ${c.money.direction === 'owed_to_you' ? 'owed to you' : 'you owe'}${c.money.what ? ` · ${c.money.what}` : ''}`, 0.6);
  for (const d of c.deadlines ?? []) add('deadline', `${d.date}${d.what ? ` — ${d.what}` : ''}`, 0.5);
  for (const cm of c.commitments ?? []) add('commitment', `${cm.who}: ${cm.what}${cm.due ? ` (due ${cm.due})` : ''}`, 0.5);
  return edges;
}

/** Mentions from a comprehension's THIRD-PARTY participants (Q6 "who else is in this") — a proposed,
 *  single-endpoint VALUE edge on the counterpart naming each other party in the thread (the syndic, a
 *  referenced lawyer, a partner org). Single-endpoint so it PROJECTS into the engagement dossier: a
 *  two-endpoint edge to a party that isn't a context member would be dropped (project() requires BOTH
 *  endpoints to be members), and a mentioned party rarely is one. Captures even un-resolved parties
 *  (no graph entity needed). Deduped + bounded by the caller. */
export function mentionEdges(counterpartRecordId: string, mentioned: Array<{ name?: string; role?: string }>, ownerPrincipalId: string | null, threadId: string): ComprehensionEdge[] {
  const prov = { sphere: 'inbound' as const, trust: 'known' as const, messageId: threadId };
  const out: ComprehensionEdge[] = [];
  const seen = new Set<string>();
  for (const m of mentioned) {
    const name = (m.name ?? '').trim();
    if (!name) continue;
    const value = m.role ? `${name} (${m.role})` : name;
    const key = value.toLowerCase();
    if (seen.has(key)) continue; // dedup
    seen.add(key);
    out.push({ subjectRecord: counterpartRecordId, predicate: 'mentions', value, provenance: prov, confidence: 0.45, status: 'proposed', principalId: ownerPrincipalId });
  }
  return out;
}
