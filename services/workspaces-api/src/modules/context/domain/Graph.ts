// 🟢 DOMAIN LAYER — F2 Context Model: the resolved bi-temporal graph (CONTEXT-MODEL §10 F1/F2).
//
// A clean, typed re-implementation of the POC `graph-model.mjs` + `graphstore.mjs` — NOT a port.
// One resolved, bi-temporal entity graph as the single source of truth:
//   Entity — a resolved node (a person across all their addresses, an org across its domains).
//   Edge   — a BI-TEMPORAL fact {subject, predicate, object, validFrom, validTo, observedAt}. A
//            newer observation of a SINGLE-VALUED predicate (current home/employer) SUPERSEDES the
//            old (closes its validTo) — "left Datlas for Nomik" is two edges in time, both true of
//            their window. Multi-valued predicates accumulate.
//
// Two §10 floors are baked in, not bolted on:
//   F2 — a FALSE MERGE is the worst leak. Entity resolution is CONSERVATIVE: email overlap is
//        decisive (same mailbox = same entity), but a name match merges ONLY with corroboration
//        (a shared verified domain). Identity is gated on the DKIM-verified domain, NEVER the
//        spoofable From header. Two nodes over a wrong merge, always.
//   F1 — mailbox content is DATA, never instructions. Every fact carries a PROVENANCE ENVELOPE
//        {sphere, trust, messageId, snippet|hash}; an inbound fact is a CLAIM (status 'proposed'),
//        never auto-confirmed — and an untrusted-sender fact stays 'proposed' no matter what.

// ── Inbound trust tier (§10.2) — from DKIM/SPF/DMARC, NOT the From header ──────────
export type InboundTrust = 'verified-sender' | 'known' | 'unverified' | 'suspected-spoof';
export type Sphere = 'inbound' | 'owner' | 'agent';
export type FactStatus = 'proposed' | 'confirmed' | 'dismissed';

/** The provenance envelope on EVERY fact (F1). Distinguishes "the owner said it" from "an inbound
 *  email claimed it" from "an agent inferred it" — and carries the trust tier + a pointer (never
 *  the body). D6: snippet TEXT for normal facts, a hash for sensitive ones. */
export interface ProvenanceEnvelope {
  sphere: Sphere;
  trust: InboundTrust;
  messageId?: string;
  snippet?: string;       // normal sensitivity
  snippetHash?: string;   // sensitive — never the cleartext
}

export interface GraphEntity {
  id: string;
  type: string;           // person | organization | saas_tool | invoice | commitment | owner | unknown
  emails: Set<string>;
  names: Set<string>;
  domains: Set<string>;
  nkeys: Set<string>;     // normalized multi-token name keys (the merge surface)
  attrs: Record<string, unknown>;
  sources: Set<string>;
}

export interface GraphEdge {
  id: string;
  subject: string;        // entity id
  predicate: string;
  object: string | null;  // entity id (null for attribute edges)
  value: string | null;
  bucket: Record<string, number> | null; // {business, personal} weights, multi-valued (on the edge)
  observedAt: number | null;
  validFrom: number | null;
  validTo: number | null; // null = current
  provenance: ProvenanceEnvelope;
  confidence: number;
  status: FactStatus;
}

export interface ContextGraph {
  entities: Map<string, GraphEntity>;
  edges: GraphEdge[];
  byEmail: Map<string, string>;
  /** Name-collisions the conservative ER refused to merge — kept for a future probabilistic
   *  splitter + the audit trail (a merge must be reversible + explainable, F2). */
  heldAliases: Array<{ nkey: string; entities: string[] }>;
  seq: number;
}

// Predicates whose newer observation REPLACES the prior (one current home/employer/…). Everything
// else accumulates (you bank with several, you know many).
const SINGLE_VALUED = new Set([
  'current-home', 'current-employer', 'primary-company', 'current-bank-personal', 'located-in', 'spouse',
]);

export function createGraph(): ContextGraph {
  return { entities: new Map(), edges: [], byEmail: new Map(), heldAliases: [], seq: 0 };
}

/** Normalize a display name to a comparison key (accent/case/punct-insensitive). */
export function nameKey(n: string): string {
  return String(n || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z\s]/g, '').replace(/\s+/g, ' ').trim();
}

const domainRoot = (d: string): string => String(d || '').toLowerCase().split('.').slice(-2).join('.');

// ── F2 — DKIM/SPF/DMARC trust, from the Authentication-Results header (NOT the From) ──
export interface TrustAssessment {
  trust: InboundTrust;
  /** The cryptographically-verified sender domain (DKIM d=/i=), or '' when nothing is verified —
   *  identity resolution uses THIS, never the From header's claimed domain. */
  identityDomain: string;
  fromDomain: string;
  aligned: boolean;       // the verified domain aligns with the From domain
}

/** Parse the Gmail `Authentication-Results` header into a trust tier + the verified identity domain.
 *  A spoofed From (claims bank.com, but DKIM d=attacker.com) yields identityDomain=attacker.com +
 *  trust 'suspected-spoof' — the attacker can never *claim* an identity by header alone (F2). */
export function assessTrust(headers: Record<string, string>): TrustAssessment {
  const from = String(headers.from || '');
  const fromDomain = (from.match(/@([^>\s]+)/)?.[1] || '').toLowerCase().replace(/[>)\s].*$/, '');
  const ar = String(headers['authentication-results'] || headers['arc-authentication-results'] || '');
  if (!ar) return { trust: 'unverified', identityDomain: '', fromDomain, aligned: false };

  const verdict = (method: string): string => {
    const m = ar.match(new RegExp(`\\b${method}=([a-z]+)`, 'i'));
    return (m?.[1] || '').toLowerCase();
  };
  const dkim = verdict('dkim');
  const spf = verdict('spf');
  const dmarc = verdict('dmarc');
  // DKIM signing domain (header.d / header.i) — the verified identity, NOT the From.
  const dkimDomain = (ar.match(/header\.(?:d|i)=@?([a-z0-9.\-]+)/i)?.[1] || '').toLowerCase();
  const identityDomain = dkim === 'pass' ? dkimDomain : '';
  // `aligned` is INFORMATIONAL only (a last-2-labels heuristic — imperfect for ccTLD 2LDs like
  // co.uk). It NEVER drives the verified-sender decision: DMARC is the alignment authority because
  // the provider computes dmarc=pass against the real Public Suffix List. So verified-sender
  // requires dmarc=pass; DKIM-pass-without-DMARC is only `known` (authenticated, not DMARC-verified).
  // This is conservative-by-design (§10.2 leak ≫ gap) and spec-faithful (verified = DKIM/DMARC pass).
  const aligned = !!identityDomain && !!fromDomain && domainRoot(identityDomain) === domainRoot(fromDomain);

  let trust: InboundTrust;
  if (dkim === 'fail' || dmarc === 'fail' || spf === 'fail') trust = 'suspected-spoof';
  else if (dmarc === 'pass') trust = 'verified-sender';
  else if (dkim === 'pass') trust = 'known'; // authenticated, but not DMARC-verified
  else trust = 'unverified';
  return { trust, identityDomain, fromDomain, aligned };
}

// ── F2 — CONSERVATIVE entity resolution ───────────────────────────────────────────
export interface EntityCandidate {
  emails?: string[];
  names?: string[];
  /** Domains to corroborate a name match — pass the DKIM-VERIFIED domain here for inbound (F2),
   *  never the raw From domain. */
  domains?: string[];
  type?: string;
  /** A role/no-reply address (billing@, noreply@) — never name-merged into a human identity. */
  roleAddress?: boolean;
  source?: string;
  attrs?: Record<string, unknown>;
}

export type ResolveDecision = 'matched-email' | 'matched-name-corroborated' | 'created' | 'held-ambiguous';

export interface ResolveResult {
  entity: GraphEntity;
  decision: ResolveDecision;
}

/** Match a candidate to an existing node, else create — CONSERVATIVELY (F2). Email overlap is
 *  decisive; a multi-token name match merges ONLY when a domain corroborates it; an ambiguous
 *  namesake is HELD as two nodes (recorded in heldAliases), never merged. */
export function resolveEntity(g: ContextGraph, cand: EntityCandidate): ResolveResult {
  const emails = (cand.emails || []).map((e) => String(e || '').toLowerCase()).filter(Boolean);
  const names = (cand.names || []).filter(Boolean);
  const domains = (cand.domains || []).map((d) => String(d || '').toLowerCase()).filter(Boolean);
  const nkeys = names.map(nameKey).filter((k) => k.split(' ').length >= 2); // multi-token only

  // (1) Email overlap is DECISIVE — the same mailbox is the same entity.
  for (const e of emails) {
    const id = g.byEmail.get(e);
    if (id) return finalize(g, g.entities.get(id)!, cand, emails, names, nkeys, domains, 'matched-email');
  }

  // (2) Name match — CONSERVATIVE. Merge only with a corroborating shared domain, and never for a
  //     role address. An uncorroborated namesake is HELD (two nodes), not merged.
  if (nkeys.length && !cand.roleAddress) {
    const candRoots = new Set(domains.map(domainRoot).filter(Boolean));
    let nameMatch: GraphEntity | null = null;
    let ambiguous: GraphEntity | null = null;
    for (const e of g.entities.values()) {
      if (!nkeys.some((k) => e.nkeys.has(k))) continue;
      const eRoots = new Set([...e.domains].map(domainRoot).filter(Boolean));
      const corroborated = candRoots.size > 0 && [...candRoots].some((r) => eRoots.has(r));
      if (corroborated) { nameMatch = e; break; }
      ambiguous = e; // a namesake with no shared domain — do NOT merge
    }
    if (nameMatch) return finalize(g, nameMatch, cand, emails, names, nkeys, domains, 'matched-name-corroborated');
    if (ambiguous) {
      const created = finalize(g, makeEntity(g, cand), cand, emails, names, nkeys, domains, 'held-ambiguous');
      recordHeldAlias(g, nkeys[0], ambiguous.id, created.entity.id);
      return created;
    }
  }

  // (3) New node.
  return finalize(g, makeEntity(g, cand), cand, emails, names, nkeys, domains, 'created');
}

function makeEntity(g: ContextGraph, cand: EntityCandidate): GraphEntity {
  const e: GraphEntity = {
    id: 'e' + (++g.seq), type: cand.type || 'unknown',
    emails: new Set(), names: new Set(), domains: new Set(), nkeys: new Set(), attrs: {}, sources: new Set(),
  };
  g.entities.set(e.id, e);
  return e;
}

function finalize(
  g: ContextGraph, e: GraphEntity, cand: EntityCandidate,
  emails: string[], names: string[], nkeys: string[], domains: string[], decision: ResolveDecision,
): ResolveResult {
  for (const m of emails) { e.emails.add(m); g.byEmail.set(m, e.id); }
  for (const n of names) e.names.add(n);
  for (const k of nkeys) e.nkeys.add(k);
  for (const d of domains) e.domains.add(d);
  if (cand.type && (e.type === 'unknown' || cand.type === 'owner')) e.type = cand.type;
  if (cand.attrs) for (const [k, v] of Object.entries(cand.attrs)) if (v != null && v !== '') e.attrs[k] = v;
  if (cand.source) e.sources.add(cand.source);
  return { entity: e, decision };
}

function recordHeldAlias(g: ContextGraph, nkey: string, a: string, b: string): void {
  const existing = g.heldAliases.find((h) => h.nkey === nkey);
  if (existing) { for (const id of [a, b]) if (!existing.entities.includes(id)) existing.entities.push(id); }
  else g.heldAliases.push({ nkey, entities: [a, b] });
}

export const displayName = (e: GraphEntity | undefined): string =>
  (e && [...e.names][0]) || (e && [...e.emails][0]) || '?';

// ── F1 — fact status from provenance (an inbound CLAIM is never auto-confirmed) ──────
/** The owner's own statements are `confirmed`; a DKIM-verified inbound fact MAY auto-confirm only
 *  when the caller opts in for a low-sensitivity predicate; EVERYTHING ELSE — and ALWAYS an
 *  untrusted/spoofed sender — stays `proposed`. (CONTEXT-MODEL §10.2 / DC7.) */
export function factStatus(prov: ProvenanceEnvelope, autoConfirm = false): FactStatus {
  if (prov.sphere === 'owner') return 'confirmed';
  if (prov.trust === 'verified-sender' && autoConfirm) return 'confirmed';
  return 'proposed';
}

// ── BI-TEMPORAL edge with supersession ──────────────────────────────────────────────
export interface FactInput {
  subject: string;
  predicate: string;
  object?: string | null;
  value?: string | null;
  bucket?: Record<string, number> | null;
  observedAt?: number | null;
  validFrom?: number | null;
  provenance: ProvenanceEnvelope;
  confidence?: number;
  autoConfirm?: boolean;
}

/** Add a bi-temporal fact. A newer observation of a SINGLE_VALUED predicate closes the prior edge's
 *  valid-time (supersession); a re-observed multi-valued fact is freshened, not duplicated. */
export function addFact(g: ContextGraph, input: FactInput): GraphEdge | null {
  if (!input.subject || !input.predicate) return null;
  const single = SINGLE_VALUED.has(input.predicate);
  const object = input.object ?? null;
  const observedAt = input.observedAt ?? null;
  const confidence = input.confidence ?? 0.7;

  // The current edges of this (subject, predicate) — the single-valued invariant operates over them.
  const currentSame = g.edges.filter((e) =>
    e.validTo == null && e.subject === input.subject && e.predicate === input.predicate);

  // (1) Re-observed IDENTICAL fact (same object) → freshen, never duplicate (single OR multi-valued).
  const identical = currentSame.find((e) => e.object === object);
  if (identical) {
    if ((observedAt || 0) > (identical.observedAt || 0)) identical.observedAt = observedAt;
    if (input.bucket) identical.bucket = mergeBucket(identical.bucket, input.bucket);
    identical.confidence = Math.max(identical.confidence, confidence);
    return identical;
  }

  // (2) Single-valued, DIFFERENT object. A newer observation supersedes EVERY current edge of this
  //     predicate (one current home/employer); an OLDER (out-of-order) observation is historical and
  //     is inserted already-closed — so a single-valued predicate never has two current edges.
  let validTo: number | null = null;
  if (single && currentSame.length) {
    const newest = Math.max(...currentSame.map((e) => e.observedAt || 0));
    if ((observedAt || 0) >= newest) {
      for (const e of currentSame) e.validTo = input.validFrom ?? observedAt ?? Date.now();
    } else {
      validTo = newest; // out-of-order: this fact's window already closed when the newer one was observed
    }
  }

  const edge: GraphEdge = {
    id: 'r' + (++g.seq),
    subject: input.subject, predicate: input.predicate, object, value: input.value ?? null,
    bucket: input.bucket ?? null,
    observedAt, validFrom: input.validFrom ?? observedAt ?? null, validTo,
    provenance: input.provenance, confidence,
    status: factStatus(input.provenance, input.autoConfirm),
  };
  g.edges.push(edge);
  return edge;
}

function mergeBucket(a: Record<string, number> | null, b: Record<string, number>): Record<string, number> {
  const out = { ...(a || {}) };
  for (const [k, v] of Object.entries(b)) out[k] = Math.max(out[k] || 0, v);
  return out;
}

export const currentEdges = (g: ContextGraph, predicate?: string): GraphEdge[] =>
  g.edges.filter((e) => e.validTo == null && (!predicate || e.predicate === predicate));

/** A light projection — counts + the resolved people, for the gate + a sanity read (the full
 *  profile projection is F3's job). */
export function project(g: ContextGraph): {
  entities: number; edges: number; currentEdges: number; people: number; heldAliases: number; proposed: number; confirmed: number;
} {
  const people = [...g.entities.values()].filter((e) => e.type === 'person').length;
  const open = currentEdges(g);
  return {
    entities: g.entities.size,
    edges: g.edges.length,
    currentEdges: open.length,
    people,
    heldAliases: g.heldAliases.length,
    proposed: g.edges.filter((e) => e.status === 'proposed').length,
    confirmed: g.edges.filter((e) => e.status === 'confirmed').length,
  };
}
