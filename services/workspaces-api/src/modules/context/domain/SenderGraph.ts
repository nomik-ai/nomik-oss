// 🟢 DOMAIN LAYER — B0 Context Genesis: the sender graph + classifier (CONTEXT-GENESIS §3.4).
//
// A clean, typed re-implementation of the POC's `buildAndClassify` + `classify.mjs`
// (poc/context-genesis) — NOT a port. The core insight (§3.1): classify SENDERS, not
// messages — 184k messages collapse to ~few-thousand senders, ~few-hundred that matter; one
// verdict on a domain covers thousands of emails. Pure metadata in, classified senders out;
// no I/O, no LLM, fully unit-testable. Every call here is STRUCTURAL (role, bucket, sensitivity
// from domain + headers); the semantic refinement tier is later (F2 ER / the model pass).

import {
  parseAddr, splitAddrs, domainOf, PERSONAL_PROVIDERS, isRoleAddress, hasFinanceSignal, nameLooksPersonal,
  localPartMatchesName, looksLikeInvoiceSubject, isBankDomain, isSensitiveDomain, ownerTokensOf, isOwnerAddress,
} from './mail';
import { detectLanguage } from './language';
import { jaroWinkler } from './similarity';
import { assessTrust, type InboundTrust } from './Graph';
import { headerIsAutomated, behaviourIsAutomated, isAcademicDomain, isGovernmentDomain, recurringCharge } from './senderSignals';
import { typeFromSignals, sensitivityForType } from './domainType';
import type { MessageMeta, SenderProfile, SweepSensitivity, RelationRole } from './sweep';

// Verify-origin (Step 2): keep the STRONGEST signal across a sender's messages. A legit pass wins (a
// sender who EVER DMARC-verifies is trusted, despite one odd failing/forwarded message); otherwise a
// DETECTED spoof is surfaced over the mere ABSENCE of auth (suspected-spoof outranks the unverified default).
const TRUST_RANK: Record<InboundTrust, number> = { 'verified-sender': 3, known: 2, 'suspected-spoof': 1, unverified: 0 };
const bestTrust = (a: InboundTrust, b: InboundTrust): InboundTrust => (TRUST_RANK[b] > TRUST_RANK[a] ? b : a);

/** Lower-case a message's headers into a flat map (Gmail returns header arrays; the source
 *  flattens, but accept either shape defensively). */
function headersOf(m: MessageMeta): Record<string, string> {
  return m.headers ?? {};
}

interface RawSender {
  email: string;
  domain: string;
  name: string;
  inbound: number;
  outbound: number;
  directOut: number;
  replied: boolean;
  bulk: boolean;
  youInvoiced: boolean;       // the owner sent THEM an invoice/money subject → they pay you (customer)
  trust: InboundTrust;        // verify-origin — best DKIM/SPF/DMARC verdict across their messages
  autoHeader: boolean;        // RFC automation marker seen (Auto-Submitted / Precedence / List-* ) — language-independent
  subjects: string[];
  firstSeen: number;
  lastSeen: number;
}

const SCORE_RECENCY_WINDOW = 1000 * 3600 * 24 * 365; // 1y

/** Build the sender graph from accumulated metadata + classify. Drops SELF (the owner by
 *  address or ≥2 name-token match) so the owner never appears as a sender. */
export function buildSenderGraph(metas: readonly MessageMeta[], myEmail: string): {
  senders: SenderProfile[];
  myName: string;
  totalSenders: number;
} {
  const me = (myEmail || '').toLowerCase();
  const raw = new Map<string, RawSender>();
  let myName = '';
  const get = (email: string, name: string): RawSender => {
    let s = raw.get(email);
    if (!s) {
      s = { email, domain: domainOf(email), name: name || '', inbound: 0, outbound: 0, directOut: 0, replied: false, bulk: false, youInvoiced: false, trust: 'unverified', autoHeader: false, subjects: [], firstSeen: Infinity, lastSeen: 0 };
      raw.set(email, s);
    }
    if (!s.name && name) s.name = name;
    return s;
  };

  for (const m of metas) {
    const H = headersOf(m);
    const from = parseAddr(H.from || '');
    if (!from.email.includes('@')) continue;
    const when = Number(m.internalDate || 0);
    const bulk = !!(H['list-unsubscribe'] || H['list-id']);
    if (from.email === me) {
      if (!myName && from.name) myName = from.name;
      // The owner billing someone → that someone is a customer (they pay you). A FRESH money/invoice
      // subject only — a reply (Re:/Fwd:/Tr:) merely inherits the word from their thread, it isn't billing.
      const subj = H.subject || '';
      const invoiced = looksLikeInvoiceSubject(subj) && !/^\s*(re|fwd?|tr)\s*:/i.test(subj);
      // Direct (To) = who the owner actually reaches out to; Cc counts as outbound but NOT
      // direct, so a VC only ever CC'd doesn't masquerade as "most contacted".
      for (const r of splitAddrs(H.to || '')) if (r.email !== me) { const s = get(r.email, r.name); s.outbound++; s.directOut++; s.replied = true; if (invoiced) s.youInvoiced = true; }
      for (const r of splitAddrs(H.cc || '')) if (r.email !== me) { const s = get(r.email, r.name); s.outbound++; s.replied = true; if (invoiced) s.youInvoiced = true; }
      continue;
    }
    const s = get(from.email, from.name);
    s.inbound++;
    if (bulk) s.bulk = true;
    if (headerIsAutomated(H)) s.autoHeader = true; // language-independent automation marker (RFC headers)
    s.trust = bestTrust(s.trust, assessTrust(H).trust); // verify-origin from Authentication-Results
    if (s.subjects.length < 12 && H.subject) s.subjects.push(H.subject);
    if (when) { s.firstSeen = Math.min(s.firstSeen, when); s.lastSeen = Math.max(s.lastSeen, when); }

    // Reply-To reveals the real human behind a no-reply / role From (notifications@, support@ … with
    // `Reply-To: jane@company.com`). When the From is a role address but the Reply-To is an individual,
    // attribute the inbound to that person too, so they surface as a real contact — not lost as bulk noise.
    const replyTo = parseAddr(H['reply-to'] || '');
    if (replyTo.email.includes('@') && replyTo.email !== from.email && replyTo.email !== me
        && isRoleAddress(from.email) && !isRoleAddress(replyTo.email)) {
      const rt = get(replyTo.email, replyTo.name);
      rt.inbound++;
      if (rt.subjects.length < 12 && H.subject) rt.subjects.push(H.subject);
      if (when) { rt.firstSeen = Math.min(rt.firstSeen, when); rt.lastSeen = Math.max(rt.lastSeen, when); }
    }
  }

  // Owner exclusion via the shared signature (mail.ownerTokensOf/isOwnerAddress): matches the candidate's
  // EMAIL LOCAL-PART tokens too, so a second owner address with a thin display name is still dropped.
  const ownerToks = ownerTokensOf(me, myName);
  const isOwner = (s: RawSender): boolean => isOwnerAddress(s.email, s.name, ownerToks, me);

  const kept = [...raw.values()].filter((s) => (s.inbound >= 1 || s.outbound >= 2) && !isOwner(s));
  const merged = mergeEntities(kept);
  const senders = merged
    .map((s) => classifySender(s))
    .sort((a, b) => (b.inbound + b.outbound) - (a.inbound + a.outbound));
  return { senders, myName, totalSenders: raw.size };
}

interface MergedSender extends RawSender { emails: string[]; }

/** Entity resolution / DEDUP — collapse the SAME person across addresses into one entity
 *  (conservative: people merge GLOBALLY by display name; services/role accounts collapse by
 *  domain). Counts summed, all emails kept. Prefer two records over a wrong merge (F2). */
export function mergeEntities(senders: readonly RawSender[]): MergedSender[] {
  const groups = new Map<string, MergedSender>();
  for (const s of senders) {
    // DKIM-keyed ER (verify-origin): a sender whose mail FAILS authentication is NEVER fused into the real
    // entity its From claims — a spoofed "ceo@company.com" (DKIM d=attacker) gets its own isolated record,
    // not merged into the real company. Resolution keys on the verified identity, not the spoofable From.
    if (s.trust === 'suspected-spoof') { groups.set('spoof:' + s.email, { ...s, subjects: [...s.subjects], emails: [s.email] }); continue; }
    const nm = (s.name || '').toLowerCase().replace(/\(via[^)]*\)/g, '').replace(/\s+/g, ' ').trim();
    const root = (s.domain || '').split('.').slice(-2).join('.');
    const brand = root.split('.')[0];
    const personalProvider = PERSONAL_PROVIDERS.has(s.domain);
    const roleAddr = isRoleAddress(s.email);
    const nameIsBrand = brand.length > 2 && nm.replace(/\s+/g, '').includes(brand);
    const words = nm.split(' ').filter(Boolean).length;
    const looksPerson = words >= 2 && words <= 4 && !s.bulk && !roleAddr && !nameIsBrand;
    const key = (personalProvider || looksPerson) ? (nm.length > 2 ? 'p:' + nm : 'e:' + s.email) : 'd:' + root;
    const g = groups.get(key);
    if (!g) { groups.set(key, { ...s, subjects: [...s.subjects], emails: [s.email] }); continue; }
    g.inbound += s.inbound;
    g.outbound += s.outbound;
    g.directOut += s.directOut;
    g.replied = g.replied || s.replied;
    g.youInvoiced = g.youInvoiced || s.youInvoiced;
    g.trust = bestTrust(g.trust, s.trust);
    g.autoHeader = g.autoHeader || s.autoHeader;
    g.bulk = g.bulk && s.bulk;
    if (!g.emails.includes(s.email)) g.emails.push(s.email);
    g.subjects = g.subjects.concat(s.subjects).slice(0, 12);
    g.lastSeen = Math.max(g.lastSeen, s.lastSeen);
    g.firstSeen = Math.min(g.firstSeen, s.firstSeen);
  }
  return fuzzyMergePeople([...groups.values()]);
}

const FUZZY_NAME = 0.92; // Jaro-Winkler floor — a typo/initial, not a different person
const rootOf = (email: string): string => domainOf(email).split('.').slice(-2).join('.');
const normName = (n: string): string => (n || '').toLowerCase().replace(/\(via[^)]*\)/g, '').replace(/\s+/g, ' ').trim();

/** Fuzzy ER (cheap tier, no dep): a CONSERVATIVE second pass that merges person-groups whose names are
 *  near-identical (Jaro-Winkler ≥ 0.92) AND share a domain root — catching typos/initials across
 *  addresses ("Jon Smith"@acme + "John Smith"@acme). The shared domain corroborates, so two namesakes on
 *  DIFFERENT domains stay apart (F2: prefer two records over a wrong merge). Additive, union-find. */
export function fuzzyMergePeople(groups: MergedSender[]): MergedSender[] {
  const looksP = groups.map((g) => { const w = normName(g.name).split(' ').filter(Boolean).length; return w >= 2 && w <= 4 && !g.bulk; });
  const roots = groups.map((g) => new Set(g.emails.map(rootOf)));
  const parent = groups.map((_, i) => i);
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) {
    if (!looksP[i] || !looksP[j]) continue;
    if (jaroWinkler(normName(groups[i].name), normName(groups[j].name)) < FUZZY_NAME) continue;
    if (![...roots[i]].some((r) => r && roots[j].has(r))) continue; // need a shared domain root
    parent[find(i)] = find(j);
  }
  const survivors = new Map<number, MergedSender>();
  for (let i = 0; i < groups.length; i++) {
    const r = find(i);
    const keep = survivors.get(r);
    if (!keep) { survivors.set(r, groups[i]); continue; }
    keep.inbound += groups[i].inbound; keep.outbound += groups[i].outbound; keep.directOut += groups[i].directOut;
    keep.replied = keep.replied || groups[i].replied;
    keep.youInvoiced = keep.youInvoiced || groups[i].youInvoiced;
    keep.bulk = keep.bulk && groups[i].bulk;
    for (const e of groups[i].emails) if (!keep.emails.includes(e)) keep.emails.push(e);
    keep.subjects = keep.subjects.concat(groups[i].subjects).slice(0, 12);
    keep.lastSeen = Math.max(keep.lastSeen, groups[i].lastSeen);
    keep.firstSeen = Math.min(keep.firstSeen, groups[i].firstSeen);
  }
  return [...survivors.values()];
}

/** Structural classification — role + bucket + sensitivity + the deep-read priority. Language-
 *  agnostic: a personal-provider non-bulk sender is a person; a bulk sender is bulk; everything
 *  else is a provisional organization. */
export function classifySender(s: MergedSender): SenderProfile {
  const personalProvider = PERSONAL_PROVIDERS.has(s.domain);
  // A person on a CUSTOM domain (not a consumer provider) is otherwise misread as an org — the #1
  // classifier gap (see pnpm genesis:score). Promote to person when the address reads like an individual
  // (human-shaped name, not a role/bulk/org-suffixed account) AND we hold a relationship/identity signal:
  // the owner replied, the owner reached out directly, OR the mailbox is NAMED after the person
  // (hrambhujun@…, jane.doe@…). The old `&& replied` gate alone was window-fragile — a real person you
  // last replied to outside the swept window collapsed to 'organization'; the OR keeps them a person.
  // Evidence-first "is this machinery / a role account?" — RFC headers + send-only behaviour (language-
  // independent), with the ROLE_LOCAL word list as a weak cold-start FALLBACK only (§ replace words with evidence).
  const automated = s.autoHeader || behaviourIsAutomated(s) || isRoleAddress(s.email);
  const looksIndividual = !s.bulk && !automated && nameLooksPersonal(s.name)
    && (s.replied || s.directOut > 0 || localPartMatchesName(s.email, s.name));
  const role: SenderProfile['role'] = personalProvider
    ? (s.bulk ? 'bulk' : 'person')
    : (s.bulk ? 'bulk' : (looksIndividual ? 'person' : 'organization'));
  const bucket: SenderProfile['bucket'] = personalProvider ? 'personal' : 'business';
  const noise = (s.bulk || role === 'bulk') && !s.replied;
  const human = (!s.bulk && role === 'person') || s.replied;
  const sensitivity = sensitivityOf({ role, personalProvider, email: s.email, subjects: s.subjects });
  const relationRole = deriveRelationRole({ role, bucket, sensitivity, bulk: s.bulk, replied: s.replied, youInvoiced: s.youInvoiced, recurringCharge: recurringCharge(s.subjects) });
  const priority = priorityOf(s, human);
  return {
    email: s.email,
    emails: s.emails,
    domain: s.domain,
    name: s.name,
    inbound: s.inbound,
    outbound: s.outbound,
    replied: s.replied,
    bulk: s.bulk,
    firstSeen: Number.isFinite(s.firstSeen) ? s.firstSeen : 0,
    lastSeen: s.lastSeen,
    role,
    bucket,
    sensitivity,
    relationRole,
    trust: s.trust,
    language: detectLanguage(s.subjects),
    human,
    noise,
    priority,
  };
}

/** The PROPOSED relational role (CONTEXT-MODEL "position, not label") — what a sender is TO the owner,
 *  from structure alone. Ordered so the strongest signal wins: a personal-provider individual is
 *  `personal`; someone you BILLED is a `customer` (they pay you — directional, the wedge); a financial
 *  sender whose invoices you pay is a `vendor`; a newsletter/notification is `bulk`; everything else is a
 *  business `contact` (the finer partner/supplier split needs comprehension). Proposed; the owner disposes. */
export function deriveRelationRole(s: { role: SenderProfile['role']; bucket: SenderProfile['bucket']; sensitivity: SweepSensitivity; bulk: boolean; replied: boolean; youInvoiced: boolean; recurringCharge?: boolean }): RelationRole {
  if (s.bucket === 'personal' && s.role === 'person') return 'personal';
  if (s.youInvoiced) return 'customer';            // you billed them → they pay you (direction: money IN)
  if (s.sensitivity === 'financial' || s.recurringCharge) return 'vendor'; // they bill you (recurring charge = subscription) → money OUT
  if (s.role === 'bulk' || (s.bulk && !s.replied)) return 'bulk';
  return 'contact';
}

/** The per-sender sensitivity tier (D5 — uncertain → stricter). A personal-provider person is
 *  `personal` (owner-only by default); a finance role/money signal is `financial`; else `normal`.
 *  The `sensitive` tier (health/legal) is set by the later semantic tier, not structurally here. */
export function sensitivityOf(input: { role: SenderProfile['role']; personalProvider: boolean; email: string; subjects: readonly string[] }): SweepSensitivity {
  // Route the domain TYPE through the single authority (evidence-first; the bank/health WORDS are demoted to
  // a low-confidence cold-start input, superseded by the model/owner verdict in DomainTypeStore at the app layer).
  const domain = domainOf(input.email);
  const verdict = typeFromSignals({
    academic: isAcademicDomain(domain), government: isGovernmentDomain(domain), consumerProvider: input.personalProvider,
    bankWord: isBankDomain(input.email), healthLegalWord: isSensitiveDomain(input.email),
  });
  const fromType = sensitivityForType(verdict.type);
  if (fromType === 'sensitive') return 'sensitive';                 // health / legal → owner-only (§10.4-a)
  if (input.role === 'person' && input.personalProvider) return 'personal';
  if (fromType === 'financial' || hasFinanceSignal(input.email, input.subjects)) return 'financial';
  return 'normal';
}

/** Engagement-based deep-read priority — human-first, recent-first, bulk sinks (CONTEXT-GENESIS §3.5). */
function priorityOf(s: RawSender, human: boolean): number {
  const recency = s.lastSeen ? Math.max(0, 1 - (Date.now() - s.lastSeen) / SCORE_RECENCY_WINDOW) : 0;
  return (s.replied ? 100 : 0)
    + (human ? 60 : 0)
    + 3 * recency
    + Math.log2(1 + s.inbound + s.outbound)
    - (s.bulk ? 90 : 0);
}
