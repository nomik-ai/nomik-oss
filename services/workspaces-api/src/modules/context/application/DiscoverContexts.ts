// 🔵 APPLICATION LAYER — C0 Context discovery (RD2: auto-propose + one-tap confirm).
//
// A clean, typed re-implementation of the POC co-participation graph (poc/context-genesis/
// graph.mjs) — NOT a port of the .mjs. The truth signal for "these people are related" is
// "they appeared on the same email thread" (no keywords): we build a weighted graph among
// NON-owner participants (the owner is the hub on every thread, so we drop him and let the
// real sub-communities separate), cluster it by label propagation, and TYPE each community
// by its membership domain signature. Pure metadata already fetched in the sweep — zero
// extra API calls, and pure TS — no DB, no LLM, fully unit-testable.
//
// What this slice does NOT do: the LLM naming pass (graph.mjs `nameGroups`) that gives each
// world a human name + refined type. That is a B-lane concern. Here the label is a
// DETERMINISTIC structural label (dominant domain / top member), and every discovered
// context is `proposed` with confidence < 1 — never auto-confirmed (RD2 / F1).

import type { ContextKind, ContextPerson, DiscoveredContext, DiscoverySummary, ContextSignature } from '../domain/types';
import { splitAddrs, domainOf, domainLabel, PERSONAL_PROVIDERS, SCHOOL_RE, ownerTokensOf, isOwnerAddress, type Addr } from '../domain/mail';
import { isAcademicDomain, isSystemSender, headerIsAutomated } from '../domain/senderSignals';
import { tokenize, idf, vectorize, cosine, topTerms, type Vector } from '../domain/textVector';
import { splitWeakBridges, type Adjacency } from '../domain/community';

export interface ThreadMeta {
  threadId: string;
  /** Lower-cased header name → value. Reads `from`/`to`/`cc` for participants and
   *  `list-id`/`list-unsubscribe` to skip bulk mail (a 500-recipient newsletter is not a loop). */
  headers: Record<string, string>;
}

export interface SenderIdentity {
  name?: string;
  email?: string;
  /** Merged alias addresses for one identity (the sender-graph's resolution output). */
  emails?: string[];
}

export interface DiscoverInput {
  metas: ThreadMeta[];
  senders?: SenderIdentity[];
  myEmail: string;
  myName?: string;
  /** The owner's own company domains — a cluster on one of these types as a `venture`. */
  ownDomains?: string[];
  /** Top-N communities to return (default 14, matching the POC). */
  limit?: number;
}

const SEP = ' ';
const CONTENT_SIM = 0.5;        // cosine threshold — only a strong topical match bridges (F2: conservative)
const CONTENT_MAX_NODES = 2000; // skip the O(n²) content pass above this (stay lean on a huge mailbox)
const MAX_THREAD_PARTICIPANTS = 12; // a thread wider than this is a BROADCAST (an AGM convocation, a mass CC),
//                                     not a working loop — it would forge a spurious 30-clique. The people in
//                                     a real matter also share narrower threads, so dropping the broadcast
//                                     loses no real structure, only the blob it would otherwise create.
const ADDR_IN_SUBJECT = /[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi; // strip emails embedded in subjects before topic
//                                     tokenizing — an address ("…@gmail.com") is not a topic; it injected
//                                     "gmail"/"com" and the owner's own name into the cluster's label.

/** The cluster's distinctive subject terms → a human-legible Title-Case label (the topic, in the person's
 *  own words from their subjects) — "appartement vente clés" → "Appartement Vente Clés". Upper-cases the
 *  first letter of each word only (Unicode-safe; `\b\w` mis-cases accented words like "clés" → "CléS"). */
const topicLabel = (topics: string[], n: number): string =>
  topics.slice(0, n).map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(' ');

/** The distinct registrable roots of the cluster's NON-personal (org) domains — the "how many real
 *  organizations are in this matter" signal. ≥2 ⇒ a multi-party matter (your lawyer + the opposing firm +
 *  the agency), never a personal circle, and never named after one party. The single source of that test. */
const orgRootsOf = (domains: readonly string[]): Set<string> =>
  new Set(domains.filter((d) => !PERSONAL_PROVIDERS.has(d)).map((d) => d.split('.').slice(-2).join('.')));

export class DiscoverContexts {
  /** Run community detection over a swept mailbox's metadata → typed, proposed contexts. */
  discover(input: DiscoverInput): DiscoverySummary {
    const metas = input.metas ?? [];
    const senders = input.senders ?? [];
    const myEmail = (input.myEmail || '').toLowerCase();
    const myName = (input.myName || '').toLowerCase();
    const ownDomains = (input.ownDomains ?? []).map((d) => d.toLowerCase());
    const limit = input.limit ?? 14;

    // Drop the owner from the graph (he connects everything). The shared signature (mail.ownerTokensOf/
    // isOwnerAddress) matches a participant's EMAIL LOCAL-PART tokens too, so a second owner address with a
    // thin display name (the "YOU node wrongly included" bug) is excluded, not clustered into a matter.
    const ownerToks = ownerTokensOf(myEmail, myName);
    const isOwner = (a: Addr): boolean => isOwnerAddress(a.email, a.name, ownerToks, myEmail);

    // email → canonical entity label (reuse the merged senders' identity resolution)
    const label = new Map<string, string>();
    for (const s of senders) {
      for (const e of (s.emails ?? (s.email ? [s.email] : []))) {
        if (e) label.set(e.toLowerCase(), s.name || s.email || e);
      }
    }
    const nameOf = (a: Addr): string => label.get(a.email) || a.name || a.email;

    // thread → set of non-owner participants. Skip bulk threads (list mail). Alongside, accumulate each
    // entity's subject tokens (metadata only) → its content "document" for the TF-IDF bridge below.
    const threads = new Map<string, Map<string, string>>();
    const docs = new Map<string, string[]>();
    let contentVec: Map<string, Vector> | undefined;
    for (const m of metas) {
      const H = m.headers ?? {};
      // DE-NOISE the co-participation graph: a NOTIFICATION/BROADCAST is not a working loop, and fusing its
      // recipients forges the blobs ("Invitation Gmt Gmail", "Alert Security Oracle", a 30-person AGM). Drop:
      //  (1) list / auto-submitted mail (headerIsAutomated)        — newsletters, system bulk
      //  (2) a thread whose senders are ALL system robots          — Drive shares, calendar, security alerts
      if (headerIsAutomated(H)) continue;
      const tid = m.threadId;
      if (!tid) continue;
      const froms = splitAddrs(H.from || '');
      if (froms.length && froms.every((a) => isSystemSender(a.email))) continue;
      //  (3) drop the owner AND any system robot from the participant set (a no-reply is never a "person")
      const parts = splitAddrs(`${H.from || ''},${H.to || ''},${H.cc || ''},${H['reply-to'] || ''}`)
        .filter((a) => a.email && !isOwner(a) && !isSystemSender(a.email));
      //  (4) a thread wider than MAX_THREAD_PARTICIPANTS is a broadcast, not a relationship loop → skip
      if (!parts.length || parts.length > MAX_THREAD_PARTICIPANTS) continue;
      let set = threads.get(tid);
      if (!set) { set = new Map(); threads.set(tid, set); }
      // Owner tokens are dropped from the topic vocabulary — a person's own name ("gabriel") is never the
      // TOPIC of their matters (it appears in every subject addressed to them), so it must not become a label.
      // Embedded addresses are stripped first so "gmail"/"com" never become the cluster's title.
      const subjTokens = tokenize((H.subject || '').replace(ADDR_IN_SUBJECT, ' ')).filter((t) => !ownerToks.has(t));
      for (const a of parts) {
        set.set(a.email, nameOf(a));
        if (subjTokens.length) { const d = docs.get(a.email) ?? []; d.push(...subjTokens); docs.set(a.email, d); }
      }
    }

    // weighted co-participation edges — downweight large threads (1/(n-1)) so a wide CC
    // doesn't dominate (the over-linking mega-cluster guard, §10.3); an edge needs two
    // non-owner people on the same thread.
    const W = new Map<string, number>();
    const nodes = new Map<string, string>();
    const key = (x: string, y: string): string => (x < y ? x + SEP + y : y + SEP + x);
    for (const set of threads.values()) {
      const ps = [...set.entries()];
      if (ps.length === 1) { nodes.set(ps[0][0], ps[0][1]); continue; }
      const w = 1 / (ps.length - 1);
      for (let i = 0; i < ps.length; i++) {
        nodes.set(ps[i][0], ps[i][1]);
        for (let j = i + 1; j < ps.length; j++) {
          const k = key(ps[i][0], ps[j][0]);
          W.set(k, (W.get(k) || 0) + w);
        }
      }
    }

    // CONTENT BRIDGE (cheap tier) — link entities that talk about the SAME thing even when they never
    // shared a thread (pure co-participation can't see them). TF-IDF over each entity's subject tokens,
    // then add an edge for any pair above a conservative cosine threshold. Metadata-only; deterministic;
    // the new edges flow into the SAME community detection, so a topical bridge can rescue a lone sender
    // into the cluster it really belongs to.
    const nodeIds = [...nodes.keys()];
    if (docs.size && nodeIds.length <= CONTENT_MAX_NODES) {
      const idfMap = idf([...docs.values()]);
      const vec = new Map<string, Vector>();
      for (const e of nodeIds) { const d = docs.get(e); if (d?.length) { const v = vectorize(d, idfMap); if (v.size) vec.set(e, v); } }
      for (let i = 0; i < nodeIds.length; i++) {
        const vi = vec.get(nodeIds[i]); if (!vi) continue;
        for (let j = i + 1; j < nodeIds.length; j++) {
          const vj = vec.get(nodeIds[j]); if (!vj) continue;
          const sim = cosine(vi, vj);
          if (sim >= CONTENT_SIM) { const k = key(nodeIds[i], nodeIds[j]); W.set(k, (W.get(k) || 0) + sim); }
        }
      }
      contentVec = vec;
    }

    // label propagation (synchronous, bounded rounds) → communities
    const adj = new Map<string, Array<[string, number]>>();
    for (const e of nodes.keys()) adj.set(e, []);
    for (const [k, w] of W) {
      const [a, b] = k.split(SEP);
      adj.get(a)?.push([b, w]);
      adj.get(b)?.push([a, w]);
    }
    const comm = new Map<string, number>();
    let c = 0;
    for (const e of nodes.keys()) comm.set(e, c++);
    for (let round = 0; round < 10; round++) {
      let changed = false;
      for (const e of nodes.keys()) {
        const tally = new Map<number, number>();
        for (const [nb, w] of (adj.get(e) || [])) {
          const cm = comm.get(nb)!;
          tally.set(cm, (tally.get(cm) || 0) + w);
        }
        if (!tally.size) continue;
        let best = comm.get(e)!;
        let bestW = -1;
        for (const [cc, w] of tally) if (w > bestW || (w === bestW && cc < best)) { best = cc; bestW = w; }
        if (best !== comm.get(e)) { comm.set(e, best); changed = true; }
      }
      if (!changed) break;
    }

    // assemble communities → member lists, then SPLIT weak-bridge blobs into their real matters. Label
    // propagation fuses weakly-connected sub-communities into one monster cluster ("Gabriel Datlas Gmt": a
    // VC + a lawyer + consultants glued by a few accidental shared threads). community.splitWeakBridges
    // re-examines each cluster with modularity (one Louvain level) and splits it ONLY when it genuinely
    // separates (nearly-disconnected sub-groups), never fragmenting a cohesive venture. Each FINAL group
    // (post-split) becomes one discovered context.
    interface Grp { members: string[]; emails: string[]; weight: number }
    const byComm = new Map<number, string[]>();
    for (const [e, cm] of comm) { const a = byComm.get(cm) ?? []; a.push(e); byComm.set(cm, a); }

    const groups: Grp[] = [];
    for (const emails of byComm.values()) {
      if (emails.length < 2) continue;
      const memberSet = new Set(emails);
      const ladj: Adjacency = new Map(emails.map((e) => [e, new Map<string, number>()]));
      for (const [kk, w] of W) {
        const [a, b] = kk.split(SEP);
        if (memberSet.has(a) && memberSet.has(b)) { ladj.get(a)!.set(b, w); ladj.get(b)!.set(a, w); }
      }
      for (const sub of splitWeakBridges(emails, ladj)) {
        if (sub.length < 2) continue;
        const subSet = new Set(sub);
        let weight = 0;
        for (const e of sub) for (const [b, w] of ladj.get(e)!) if (subSet.has(b)) weight += w;
        groups.push({ emails: sub, members: sub.map((e) => nodes.get(e) || e), weight: weight / 2 });
      }
    }

    // TYPE each community by its membership domain signature (structural, no keywords beyond a
    // school-domain shape + the owner's own company domains), then map type → ContextKind.
    const own = new Set(ownDomains);
    const contexts: DiscoveredContext[] = groups
      .map((g): DiscoveredContext => {
        const domains = g.emails.map(domainOf).filter(Boolean);
        const hasOwnCompany = domains.some((d) => [...own].some((o) => d === o || d.endsWith('.' + o)));
        const hasSchool = domains.some((d) => isAcademicDomain(d) || SCHOOL_RE.test(d)); // TLD convention first, words fallback
        const humanShare = domains.length ? domains.filter((d) => PERSONAL_PROVIDERS.has(d)).length / domains.length : 0;
        let topics: string[] | undefined;
        if (contentVec) {
          const agg: Vector = new Map();
          for (const e of g.emails) { const v = contentVec.get(e); if (v) for (const [t, w] of v) agg.set(t, (agg.get(t) || 0) + w); }
          if (agg.size) topics = topTerms(agg, 5);
        }
        const signature: ContextSignature = {
          domains: [...new Set(domains)].slice(0, 24), hasOwnCompany, hasSchool, humanShare,
          ...(topics && topics.length ? { topics } : {}),
        };

        // A cluster spanning ≥2 distinct orgs is a multi-party MATTER (engagement), not a personal circle —
        // even when consumer-provider addresses outnumber (the GLF case: a lawyer + 2 gmail co-buyers).
        const multiOrg = orgRootsOf(domains).size >= 2;
        // Order matters: a multi-party matter (≥2 distinct orgs — lawyers, an agency, a utility, a school as
        // a COUNTERPARTY) is an ENGAGEMENT even when a school domain is present. `hasSchool → household` only
        // holds for a SINGLE-org parent↔school circle; a school inside a deal (buying a property FOR École du
        // Nord with two law firms + Régie de l'Opéra + Enedis) is professional, not household.
        const kind: ContextKind = hasOwnCompany ? 'venture'
          : multiOrg ? 'engagement'
            : hasSchool ? 'household'
              : (humanShare > 0.6) ? 'personal'
                : 'engagement';
        // The aligned, resolved participant list (the card's inside) — name↔email↔domain, one per member
        // (community keys are unique emails), owner already excluded above. This is the ONE participant
        // shape; `emails` is the membership/overlap key projected off it (a legacy persisted reader).
        const people: ContextPerson[] = g.emails
          .map((email, k): ContextPerson => ({ name: g.members[k] || email, email, domain: domainOf(email) }))
          .slice(0, 30);
        const emails = people.map((p) => p.email).slice(0, 24);
        return {
          kind,
          label: this.labelFor(kind, signature, people, own),
          people,
          emails,
          weight: +g.weight.toFixed(2),
          size: people.length,
          confidence: this.confidenceFor(g.weight, people.length),
          signature,
        };
      })
      .sort((a, b) => b.weight - a.weight)
      .slice(0, limit);

    return { contexts, threads: threads.size, nodes: nodes.size, edges: W.size };
  }

  /** A deterministic structural label from the cluster's signature (no LLM). Ventures/engagements
   *  name from their dominant org domain; personal circles from the top member; households are
   *  named by the school domain when present. */
  private labelFor(kind: ContextKind, sig: ContextSignature, people: ContextPerson[], own: Set<string>): string {
    const orgDomains = sig.domains.filter((d) => !PERSONAL_PROVIDERS.has(d));
    if (kind === 'venture') {
      const ownHit = sig.domains.find((d) => [...own].some((o) => d === o || d.endsWith('.' + o)));
      return domainLabel(ownHit || orgDomains[0] || sig.domains[0] || 'Venture');
    }
    if (kind === 'engagement') {
      // A matter spanning ≥2 distinct orgs (your lawyer + the opposing firm + the agency) is ONE thing
      // named after the wrong party if we pick a domain — name it by its shared topic instead (track E lite;
      // the model namer sharpens it later). Single-org engagements keep the precise org label.
      if (orgRootsOf(sig.domains).size >= 2 && sig.topics?.length) return topicLabel(sig.topics, 3);
      if (orgDomains[0]) return domainLabel(orgDomains[0]);
      if (sig.topics?.length) return topicLabel(sig.topics, 2);
      return domainLabel(sig.domains[0] || 'Engagement');
    }
    if (kind === 'household') {
      const school = sig.domains.find((d) => SCHOOL_RE.test(d));
      return school ? `${domainLabel(school)} (school)` : 'Household';
    }
    // personal circle — name after the top (first, highest-degree) member
    return people[0] ? `${people[0].name} & circle` : 'Personal circle';
  }

  /** Discovery confidence in [0.4, 0.95) — monotonic in cohesion, ALWAYS < 1 so a discovered
   *  context stays `proposed`, never auto-confirmed (RD2 / F1). */
  private confidenceFor(weight: number, size: number): number {
    const density = size > 0 ? weight / size : 0;
    return Math.min(0.95, 0.4 + density * 0.5);
  }
}
