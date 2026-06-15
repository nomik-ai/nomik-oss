// 🔵 APPLICATION LAYER — P3: the ONE comprehension orchestrator, shared by the on-demand needs-you/live
// path AND the first-run sweep. It wraps `comprehendNeedsYou` (the structural-rank → distilled-few →
// frontier-read → re-rank hinge) with the impure seams every caller needs, as injected PORTS:
//   · getBody   — where the transient body text comes from (the live re-fetch, or the sweep's captured
//                 consent-gated bodies). The text is read here and turned into facts; never warehoused.
//   · graph + resolver — how a fresh comprehension is PROJECTED onto the web: resolve the EXTERNAL
//                 counterpart entity by email, write the money/deadline/commitment edges, resolve named
//                 participants → `mentions` edges. Only entities already in the graph are linked.
// Owner-oriented: the orchestrator builds the isOwnSide predicate (so the owner's spouse is never the
// counterpart) and feeds the owner's identity into the model via the attributed thread text.
// Pure + hermetic (every dependency is a port), so one gate exercises the projection with fakes.

import type { Logger } from 'winston';
import type { ThreadComprehension } from '../domain/comprehension';
import type { Comprehender, ThreadText } from './Comprehender';
import {
  comprehendNeedsYou, comprehensionEdges, mentionEdges,
  type ComprehensionStore, type ComprehensionEdge, type LiveNeedsYouList,
} from './ComprehendNeedsYou';
import type { ThreadInput, ThreadMessage } from './ThreadIntent';
import type { Verifier } from './Verifier';
import { distillBody } from '../domain/bodyDistill';
import { ownSidePredicate } from '../domain/mail';
import { relationshipLine } from './RelationshipAccumulation';
import type { RelationshipSynthesizer } from './RelationshipSynthesizer';
import type { SenderProfile } from '../domain/sweep';

/** Business-value salience for the needs-you ranking + the comprehension selection: a paying/owed
 *  counterpart (customer > vendor > personal) is more worth your attention — and worth the frontier read —
 *  than a stranger, even after the thread goes quiet. Closes Q5 (a valuable dormant thread still surfaces). */
export function salienceFromSenders(senders: readonly SenderProfile[]): (email: string) => number {
  const VALUE: Record<string, number> = { customer: 2.5, vendor: 1.5, personal: 1, contact: 0.5, bulk: 0 };
  const v = new Map<string, number>();
  for (const s of senders) {
    const val = VALUE[s.relationRole] ?? 0;
    if (!val) continue;
    for (const e of (s.emails?.length ? s.emails : [s.email])) {
      if (e) { const k = e.toLowerCase(); v.set(k, Math.max(v.get(k) ?? 0, val)); }
    }
  }
  return (email: string) => v.get(email.toLowerCase()) ?? 0;
}

export interface GraphWriter { addEdge(e: ComprehensionEdge): Promise<unknown>; }

/** Resolve a counterpart/named entity to an existing person|organization record id (or null). */
export interface EntityResolver {
  byEmail(email: string): Promise<string | null>;
  byNameOrDomain(token: string): Promise<string | null>;
}

/** H — the distilled-content cache: read-once, reuse-everywhere. The store keeps the distilled signal of a
 *  message (owner-only, expirable); a re-read is a DB hit, not a Gmail fetch + re-strip. Empty = no cache. */
export interface DistilledBodyStore {
  get(messageId: string): Promise<string | null>;
  put(messageId: string, distilled: string, ttlMs?: number): Promise<void>;
}

export interface ComprehendMailboxDeps {
  threads: ThreadInput[];
  idsByThread: Map<string, string[]>;
  owner: string;
  ownerName?: string;        // the owner's display name — feeds the prompt + the own-side token signature
  householdEmails?: string[]; // owner-confirmed household addresses → own-side (never the counterpart)
  ownerPrincipalId: string | null;
  now: number;
  getBody: (messageId: string) => Promise<string>;
  comprehender: Comprehender | null;
  verifier?: Verifier | null;        // G — the cheap refute pass; omitted → facts surface unverified
  relationshipSynthesizer?: RelationshipSynthesizer | null; // H/SOTA — cross-thread narrative; omitted → data line only
  distilledStore?: DistilledBodyStore | null; // H — cache the distilled body (read-once); omitted → always re-fetch
  store?: ComprehensionStore;
  graph: GraphWriter;
  resolver: EntityResolver;
  isHuman?: (email: string) => boolean;
  salienceOf?: (email: string) => number;
  topN?: number;
  logger?: Logger;
}

const fmtDate = (when?: number): string | undefined => (when ? new Date(when).toISOString().slice(0, 10) : undefined);
const fromLabel = (m?: ThreadMessage): string => (m ? `${m.fromName ? m.fromName + ' ' : ''}<${m.fromEmail}>`.trim() : 'unknown');

export async function comprehendMailbox(deps: ComprehendMailboxDeps): Promise<LiveNeedsYouList> {
  const { threads, idsByThread, owner, ownerName, householdEmails, ownerPrincipalId, now, getBody, comprehender, verifier, relationshipSynthesizer, distilledStore, store, graph, resolver, isHuman, salienceOf, topN = 8, logger } = deps;

  // The owner-side predicate — the ONE source of "who is you" (owner + aliases + structural household +
  // owner-CONFIRMED household), so the counterpart is the EXTERNAL party, never the owner's spouse (RC1).
  const isOwnSide = ownSidePredicate(owner, ownerName ?? '', householdEmails ?? []);
  const ownerCtx: ThreadText['owner'] = { name: ownerName, email: owner };

  // Read the FULL ATTRIBUTED thread (RC2/RC3): the NEWEST message's raw body already carries the whole
  // conversation quoted beneath it, each segment introduced by its "On … wrote:" attribution — one fetch =
  // the entire thread (kept, not stripped). Fall back to WALKING the thread (each message distilled to its
  // signal, attributed to its real sender) for Gmail-clipped / very-long threads. Every message carries its
  // real `from` (fromName <email>), so the model can tell who is who. A getBody that returns '' (the sweep's
  // uncaptured / consent-held case) yields an empty thread → it is simply not comprehended.
  const fetchText = async (threadId: string): Promise<ThreadText> => {
    const thread = threads.find((t) => t.threadId === threadId);
    const ids = idsByThread.get(threadId) ?? [];
    const msgs = thread?.messages ?? [];
    // threadsFromMetas pushes messages + ids in lockstep → align by index, then order oldest→newest.
    const zipped = ids.map((id, k) => ({ id, m: msgs[k] as ThreadMessage | undefined }))
      .filter((x) => x.m).sort((a, b) => (a.m!.when ?? 0) - (b.m!.when ?? 0));
    const subject = msgs.at(-1)?.subject ?? thread?.messages.at(-1)?.subject ?? '';

    // Primary: the newest message, history kept → one attributed blob of the whole thread. Read-once (H):
    // the distilled blob is served from the cache when present; otherwise fetched raw, distilled, and cached.
    const newest = zipped.at(-1);
    if (newest) {
      try {
        let text = distilledStore ? await distilledStore.get(newest.id) : null;
        if (!text) {
          const d = distillBody(await getBody(newest.id), { cap: 8000, keepQuoted: true });
          text = d.text;
          if (text && distilledStore) await distilledStore.put(newest.id, text);
        }
        if (text && text.length > 80) {
          return { subject, owner: ownerCtx, messages: [{ from: fromLabel(newest.m), date: fmtDate(newest.m!.when), text }] };
        }
      } catch { /* fall through to walking */ }
    }

    // Fallback: walk the thread (bounded), each message distilled (history stripped) with its real sender.
    const messages: ThreadText['messages'] = [];
    for (const { id, m } of zipped.slice(-12)) {
      try { const d = distillBody(await getBody(id), { cap: 1500 }); if (d.text) messages.push({ from: fromLabel(m), date: fmtDate(m!.when), text: d.text }); }
      catch { /* held / no body */ }
    }
    return { subject, owner: ownerCtx, messages };
  };

  // Project each FRESH comprehension onto its EXTERNAL counterpart entity → the facts join the ONE web (Q6)
  // and flow through project(). The counterpart email is the own-side-aware structural counterpart (never the
  // spouse). Named participants (counterparty + third parties) become `mentions` edges where they resolve.
  const onComprehended = async (i: { threadId: string; counterpartEmail?: string; comprehension: ThreadComprehension }): Promise<void> => {
    if (!i.counterpartEmail) return;
    const recordId = await resolver.byEmail(i.counterpartEmail.toLowerCase());
    if (!recordId) return;
    for (const e of comprehensionEdges(i.comprehension, recordId, ownerPrincipalId, i.threadId)) await graph.addEdge(e);
    // The thread's OTHER parties (the syndic, a referenced lawyer, a partner org) → "also involved" mentions
    // on the counterpart. Value-based, so they survive projection even when they're not (yet) graph entities.
    const mentioned = (i.comprehension.participants ?? []).filter((x) => x.side === 'third_party').slice(0, 8).map((p) => ({ name: p.name, role: p.role }));
    for (const e of mentionEdges(recordId, mentioned, ownerPrincipalId, i.threadId)) await graph.addEdge(e);
  };

  const result = await comprehendNeedsYou({ threads, owner, now, fetchText, comprehender, verifier, store, onComprehended, isHuman, salienceOf, isOwnSide, topN });

  // H/SOTA — for each multi-thread counterpart: (a) write the cross-thread "where this relationship stands"
  // line (model synthesis, graceful → the data line); (b) PROJECT it as a PROPOSED, single-valued,
  // confirmable graph fact on the counterpart entity — so the durable per-person model joins the ONE web
  // (project() reads it) and SHARPENS with every sweep (single-valued → supersedes the prior). proposed →
  // the owner confirms it via the standing fact-confirm gate.
  if (result.relationships.length) {
    const items = [...result.needsYou, ...result.admin, ...result.waitingOnThem];
    await Promise.all(result.relationships.map(async (rel) => {
      if (relationshipSynthesizer) {
        const summaries = items.filter((it) => it.counterpartEmail?.toLowerCase() === rel.counterpartEmail && it.comprehension).map((it) => it.comprehension!.summary);
        try { rel.synthesis = await relationshipSynthesizer.synthesize({ counterpartName: rel.counterpartName, role: rel.role, summaries, facts: relationshipLine(rel) }); }
        catch (e) { logger?.warn?.('context.relationship_synth.failed', { error: (e as Error)?.message }); }
      }
      const recordId = await resolver.byEmail(rel.counterpartEmail);
      if (!recordId) return;
      try {
        await graph.addEdge({
          subjectRecord: recordId, predicate: 'relationship_summary', value: rel.synthesis ?? relationshipLine(rel),
          provenance: { sphere: 'inbound', trust: 'known', messageId: `relationship:${rel.counterpartEmail}` },
          confidence: 0.6, status: 'proposed', principalId: ownerPrincipalId, single: true, observedAt: now,
        });
      } catch (e) { logger?.warn?.('context.relationship_project.failed', { error: (e as Error)?.message }); }
    }));
  }
  return result;
}
