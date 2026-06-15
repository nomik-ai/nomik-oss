// 🔵 APPLICATION LAYER — Context Genesis: PERSIST the resolved graph from the onboarding sweep.
//
// Spec §6 lifecycle, "Born": the first-run sweep BUILDS the graph — it does not merely stream. This is
// the producer that closes the gap behind every read surface: until the sweep persists, project()
// (B2's graph/profile/tree), the Context Manager (G5a confirm), and the needs-you list all read empty.
//
// What it writes (all owner-private, under the request's FORCE-RLS workspace):
//   · ENTITIES   — one workspace.record per resolved sender (person | organization).
//   · NAME FACTS — a `display_name` edge per entity (the label project() reads; F1: inbound ⇒ proposed).
//   · CONTEXTS   — DiscoverContexts communities → proposed contexts (RD2: auto-propose, owner confirms).
//   · MEMBERSHIP — each entity record tagged into the contexts it participates in (record_contexts).
//
// Idempotent: skips if the workspace already has contexts (already onboarded — the B4 daily sweep owns
// the ongoing born/grows/supersedes/decays deltas from there). The pure entity derivation is tested;
// the persistence runs through small ports so it's unit-testable without a DB.

import type { Logger } from 'winston';
import type { SenderProfile, MessageMeta, RelationRole } from '../domain/sweep';
import type { InboundTrust, FactStatus } from '../domain/Graph';
import type { ContextRow, DiscoveredContext, ContextFilter } from '../domain/types';
import type { CreateContextInput } from '../domain/ContextRepository';
import { splitAddrs } from '../domain/mail';
import { DiscoverContexts, type SenderIdentity, type ThreadMeta } from './DiscoverContexts';
import { toThreadMetas } from './threadMetas';

// ── Ports (the real PostgresRecordsRepository / PostgresGraphStore / PostgresContextRepository /
//    SeedContextObjectTypes satisfy these; tests pass fakes). ─────────────────────────────────────────
export interface RecordsPort {
  defineObjectType(input: { key: string; label: string; fields: readonly unknown[]; system?: boolean; principalId?: string | null }): Promise<unknown>;
  createRecord(input: { objectType: string; fields: Record<string, unknown>; status?: string | null; ownerPrincipalId?: string | null; principalId?: string | null }): Promise<{ id: string }>;
}
export interface GraphPort {
  addEdge(input: { subjectRecord: string; predicate: string; objectRecord?: string | null; value?: string | null; provenance: { sphere: 'inbound' | 'owner' | 'agent'; trust: InboundTrust; messageId?: string }; confidence?: number; status: FactStatus; principalId?: string | null }): Promise<{ id: string }>;
}
export interface ContextPersistPort {
  listContexts(filter?: ContextFilter): Promise<ContextRow[]>;
  createContext(input: CreateContextInput): Promise<ContextRow>;
  addMembership(recordId: string, contextId: string, principalId?: string | null): Promise<{ created: boolean }>;
}
export interface SeedPort {
  seed(principalId?: string | null): Promise<{ seeded: string[] }>;
}

export interface EntityDraft {
  key: string;               // dedup key (primary email, lower-cased)
  objectType: 'person' | 'organization';
  name: string;
  email: string;
  emails: string[];
  domain: string;
  trust: InboundTrust;
  relationRole: RelationRole; // P2c — the proposed "what they are to you" (personal/vendor/contact/bulk)
}

export interface PersistResult {
  skipped: boolean;
  entities: number;
  facts: number;        // display_name edges (the label project() reads)
  relations: number;    // relation_role edges (P2c — typed nodes)
  links: number;        // co_participant edges (P2c — the connective web)
  contexts: number;
  memberships: number;
}

/** The most entities a single genesis persist writes — bounds the onboarding write time; the
 *  highest-priority senders (the ones that matter) win, the long bulk tail is left to the daily sweep. */
export const MAX_GENESIS_ENTITIES = 500;

/** The most co-participation edges a single genesis persist writes — bounds the web (strongest ties first). */
export const MAX_GENESIS_LINKS = 500;
const CO_MAX_THREAD = 6; // a wider CC is a broadcast, not a community (the mega-thread guard)

/** Pure: the co-participation web (Q6 "one connected web") — entity pairs that share a non-bulk, small
 *  thread, strongest ties first. The connective tissue: who recurs with whom in the owner's world.
 *  Honest by construction — only edges between persisted entities (emailToRecord), bulk threads skipped. */
export function coParticipationLinks(threads: readonly ThreadMeta[], emailToRecord: Map<string, string>): Array<{ a: string; b: string; weight: number }> {
  const counts = new Map<string, number>();
  for (const t of threads) {
    if (t.headers['list-id'] || t.headers['list-unsubscribe']) continue; // a bulk thread is not a community
    const recs = new Set<string>();
    for (const field of [t.headers.from, t.headers.to]) for (const a of splitAddrs(field || '')) {
      const r = emailToRecord.get(a.email.toLowerCase());
      if (r) recs.add(r);
    }
    const ids = [...recs];
    if (ids.length < 2 || ids.length > CO_MAX_THREAD) continue; // need a pair; skip mega-threads
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      const key = ids[i] < ids[j] ? `${ids[i]}|${ids[j]}` : `${ids[j]}|${ids[i]}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((x, y) => y[1] - x[1])
    .slice(0, MAX_GENESIS_LINKS)
    .map(([key, weight]) => { const [a, b] = key.split('|'); return { a, b, weight }; });
}

/** Pure: the senders that become entity records, with their resolved identity, highest-priority first.
 *  Noise + the owner are dropped — the owner is the YOU centre (a synthetic node), not a record. */
export function deriveEntities(senders: SenderProfile[], ownerEmail: string): EntityDraft[] {
  const owner = ownerEmail.toLowerCase();
  const out: EntityDraft[] = [];
  const seen = new Set<string>();
  for (const s of [...senders].sort((a, b) => b.priority - a.priority)) {
    const email = (s.email || '').toLowerCase();
    if (!email || email === owner || s.noise || seen.has(email)) continue;
    seen.add(email);
    out.push({
      key: email,
      objectType: s.role === 'person' ? 'person' : 'organization',
      name: s.name || s.domain || s.email,
      email: s.email,
      emails: s.emails?.length ? s.emails : [s.email],
      domain: s.domain,
      trust: s.replied ? 'known' : 'unverified', // inbound; F2 verified-sender needs DKIM (not known here)
      relationRole: s.relationRole ?? 'contact',
    });
  }
  return out;
}

export class GenesisGraphPersistence {
  constructor(
    private readonly records: RecordsPort,
    private readonly graph: GraphPort,
    private readonly ctx: ContextPersistPort,
    private readonly seed: SeedPort,
    private readonly logger?: Logger,
  ) {}

  async persist(input: { senders: SenderProfile[]; metas: MessageMeta[]; myEmail: string; myName: string; ownerPrincipalId: string | null }): Promise<PersistResult> {
    const zero: PersistResult = { skipped: true, entities: 0, facts: 0, relations: 0, links: 0, contexts: 0, memberships: 0 };
    // Idempotent: a workspace that already has contexts was already onboarded — the daily sweep (B4)
    // owns the ongoing deltas from here. Skip so a re-run never duplicates the genesis graph.
    if ((await this.ctx.listContexts({ includeArchived: false })).length > 0) return zero;

    await this.seed.seed(input.ownerPrincipalId); // person · organization · saas_tool · invoice · commitment

    const threadMetas = toThreadMetas(input.metas);
    const drafts = deriveEntities(input.senders, input.myEmail).slice(0, MAX_GENESIS_ENTITIES);
    const emailToRecord = new Map<string, string>();
    let entities = 0;
    let facts = 0;
    let relations = 0;
    let links = 0;
    for (const d of drafts) {
      // Fields MUST match the object_type's CLOSED schema (fieldSchema.ts; the mig-196 trigger rejects any
      // unknown key). person → {name, primary_email}; organization → {name, domain}. A bad key here silently
      // fails the whole persist ("could not save your map") and leaves the graph — and every dossier — empty.
      const fields = d.objectType === 'person'
        ? { name: d.name, ...(d.email ? { primary_email: d.email } : {}) }
        : { name: d.name, ...(d.domain ? { domain: d.domain } : {}) };
      const rec = await this.records.createRecord({
        objectType: d.objectType,
        fields,
        status: 'active',
        ownerPrincipalId: input.ownerPrincipalId,
        principalId: input.ownerPrincipalId,
      });
      entities += 1;
      for (const e of d.emails) emailToRecord.set(e.toLowerCase(), rec.id);
      // The label project() reads. Inbound ⇒ a CLAIM (proposed), never auto-confirmed (F1/§10.2).
      await this.graph.addEdge({
        subjectRecord: rec.id, predicate: 'display_name', value: d.name,
        provenance: { sphere: 'inbound', trust: d.trust }, confidence: 0.7, status: 'proposed', principalId: input.ownerPrincipalId,
      });
      facts += 1;
      // P2c — the typed node: what they are to you (proposed; the owner/comprehension disposes).
      await this.graph.addEdge({
        subjectRecord: rec.id, predicate: 'relation_role', value: d.relationRole,
        provenance: { sphere: 'inbound', trust: d.trust }, confidence: 0.6, status: 'proposed', principalId: input.ownerPrincipalId,
      });
      relations += 1;
    }

    // Communities → proposed contexts (RD2), with each entity tagged into the contexts it's part of.
    const identities: SenderIdentity[] = drafts.map((d) => ({ name: d.name, email: d.email, emails: d.emails }));
    const discovered: DiscoveredContext[] = new DiscoverContexts().discover({
      metas: threadMetas, senders: identities, myEmail: input.myEmail, myName: input.myName,
    }).contexts;

    let contexts = 0;
    let memberships = 0;
    for (const dc of discovered) {
      const c = await this.ctx.createContext({
        kind: dc.kind, label: dc.label, status: 'proposed', confidence: dc.confidence,
        ownerPrincipalId: input.ownerPrincipalId, principalId: input.ownerPrincipalId,
        discovery: { people: dc.people, emails: dc.emails, size: dc.size, signature: dc.signature, source: 'genesis-sweep' },
      });
      contexts += 1;
      for (const email of dc.emails) {
        const recId = emailToRecord.get(email.toLowerCase());
        if (!recId) continue;
        const r = await this.ctx.addMembership(recId, c.id, input.ownerPrincipalId);
        if (r.created) memberships += 1;
      }
    }

    // P2c — the co-participation web: who recurs with whom (Q6). Proposed; the owner/comprehension disposes.
    for (const link of coParticipationLinks(threadMetas, emailToRecord)) {
      await this.graph.addEdge({
        subjectRecord: link.a, predicate: 'co_participant', objectRecord: link.b,
        provenance: { sphere: 'inbound', trust: 'known' }, confidence: 0.5, status: 'proposed', principalId: input.ownerPrincipalId,
      });
      links += 1;
    }

    this.logger?.info?.('context.genesis_persist.done', { entities, facts, relations, links, contexts, memberships });
    return { skipped: false, entities, facts, relations, links, contexts, memberships };
  }
}
