// 🟢 DOMAIN LAYER — C0/B0 Context Model: structural mail utilities (language-agnostic).
//
// The ONE place address parsing + the consumer-provider / school / role-account dictionaries
// live — shared by DiscoverContexts (community detection) and SenderGraph (the sweep's
// sender classification). No keywords, no semantics: only structural facts (who is on a
// thread, which domain, role-account or person). Every SEMANTIC call (which context, which
// sensitivity tier) is layered on top of these facts, never baked into them.

import { TYPING_LEXICON as LEX } from '../data/typingLexicon';

export interface Addr { email: string; name: string; }

// Matchers BUILT from the data table (../data/typingLexicon) — the typing logic holds no inline words; the
// lexicon is editable data, regenerable from an ontology, and a hit is the weakest verdict (source 'word')
// the DomainTypeStore's model/owner verdicts supersede. Escapes regex-special chars so terms stay literal.
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stemRe = (terms: string[]): RegExp => new RegExp(terms.map(esc).join('|'), 'i');
const domainStemRe = (terms: string[]): RegExp => new RegExp('(?:^|[.\\-])(?:' + terms.map(esc).join('|') + ')', 'i');

/** Parse one RFC-5322-ish address ("Name <a@b>" | "a@b" | quoted) into {email, name}.
 *  Tolerant — real headers are messy; an address without '@' yields an empty email. */
export function parseAddr(raw: string): Addr {
  const s = String(raw ?? '').trim();
  const angle = s.match(/<([^>]+)>/);
  const email = (angle ? angle[1] : s).trim().toLowerCase().replace(/^["']|["']$/g, '');
  if (!email.includes('@')) return { email: '', name: '' };
  let name = angle ? s.slice(0, angle.index).trim().replace(/^["']|["']$/g, '') : '';
  if (!name) name = humanizeLocalPart(email.split('@')[0]); // no display name → a readable name, not "cedric.chacon"
  return { email, name };
}

/** Turn an email local-part used as a name FALLBACK into something readable: split on . _ - (drop a
 *  trailing +tag), title-case each token — "cedric.chacon" → "Cedric Chacon", "tan.transports" →
 *  "Tan Transports". A single opaque token (no separators) is just title-cased. Pure; matching always
 *  uses the raw `localPart()`, so humanizing the display name never affects owner/identity detection. */
export function humanizeLocalPart(local: string): string {
  const base = String(local ?? '').split('+')[0];
  const tokens = base.split(/[._\-]+/).filter(Boolean);
  if (tokens.length === 0) return base;
  return tokens.map((t) => t.charAt(0).toUpperCase() + t.slice(1)).join(' ');
}

/** Parse an address LIST ("a@b, Name <c@d>; e@f") into the addresses that have an email. */
export function splitAddrs(raw: string): Addr[] {
  return String(raw ?? '')
    .split(/[,;]/)
    .map((p) => parseAddr(p))
    .filter((a) => a.email.includes('@'));
}

/** The domain of an email, lower-cased ('' if malformed). */
export function domainOf(email: string): string {
  const at = String(email ?? '').lastIndexOf('@');
  return at >= 0 ? email.slice(at + 1).toLowerCase() : '';
}

/** The registrable-ish label of a domain, title-cased — "mail.acme.com" → "Acme". */
export function domainLabel(domain: string): string {
  const parts = String(domain ?? '').split('.').filter(Boolean);
  if (parts.length === 0) return domain;
  const sld = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
  return sld.charAt(0).toUpperCase() + sld.slice(1);
}

// Consumer email providers — a domain here is a "human" (personal) signal, not an org.
export const PERSONAL_PROVIDERS: ReadonlySet<string> = new Set(LEX.consumerProviders);

/** A school-shaped domain (cold-start fallback; the academic TLD convention is the primary signal). */
export const SCHOOL_RE = stemRe(LEX.schoolTerms);

/** Role / no-reply local-parts — the cold-start fallback (RFC headers + behaviour are the primary signal). */
export const ROLE_LOCAL: ReadonlySet<string> = new Set(LEX.roleLocals);

/** The local-part of an email, lower-cased. */
export function localOf(email: string): string {
  return String(email ?? '').split('@')[0]?.toLowerCase() ?? '';
}

/** Is this address a role/no-reply account (not an individual human)? */
export function isRoleAddress(email: string): boolean {
  const local = localOf(email);
  return [...ROLE_LOCAL].some((r) => local === r || local.startsWith(r + '.') || local.startsWith(r + '-'));
}

/** The owner's identity TOKEN signature — the name tokens + the connected-email local-part tokens
 *  (gabriel.klein.fr → gabriel, klein). The one source of truth for "is this address the owner?",
 *  shared by the sweep (SenderGraph) and community detection (DiscoverContexts) so the two never drift. */
export function ownerTokensOf(myEmail: string, myName: string): Set<string> {
  return new Set(
    [...localOf(myEmail).split(/[._\-0-9]+/), ...String(myName ?? '').toLowerCase().split(/\s+/)].filter((t) => t.length > 2),
  );
}

const GMAIL_DOMAINS: ReadonlySet<string> = new Set(['gmail.com', 'googlemail.com']);

/** Canonicalize an address for identity comparison: lower-case, drop the +tag, and (for Gmail, which
 *  IGNORES dots) strip dots from the local part — so gabriel.klein.fr@gmail.com, gabrielkleinfr@gmail.com
 *  and gabriel.klein.fr+x@gmail.com are all ONE inbox. The dot-insensitive owner-alias trap, closed. */
export function canonicalAddress(email: string): string {
  const e = String(email ?? '').toLowerCase().trim();
  const at = e.lastIndexOf('@');
  if (at < 0) return e;
  const domain = e.slice(at + 1);
  let local = e.slice(0, at).split('+')[0];
  if (GMAIL_DOMAINS.has(domain)) local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

/** Is this address the owner (or one of their other addresses)? Exact (or Gmail-canonical) match on the
 *  connected account, or ≥2 owner-token hits across the candidate's display-name tokens UNION its EMAIL
 *  LOCAL-PART tokens — so a second owner address with a thin/missing display name (monia.majcher@gmail.com)
 *  is still caught, while a mere namesake (one shared token) is not. Language-independent; ≥2 keeps it
 *  conservative (F2). The canonical match closes the Gmail dot/+tag alias of the owner's own inbox. */
export function isOwnerAddress(email: string, name: string, ownerTokens: Set<string>, myEmail: string): boolean {
  const e = String(email ?? '').toLowerCase();
  const my = String(myEmail ?? '').toLowerCase();
  if (e && (e === my || canonicalAddress(e) === canonicalAddress(my))) return true;
  const candidate = new Set(
    [...localOf(e).split(/[._\-0-9]+/), ...String(name ?? '').toLowerCase().split(/\s+/)].filter((t) => t.length > 2),
  );
  let hits = 0;
  for (const t of candidate) if (ownerTokens.has(t) && ++hits >= 2) return true;
  return false;
}

/** Build the "is this address on the owner's side?" predicate from the owner's name+email — the ONE
 *  constructor every caller uses so ThreadIntent / comprehension agree with SenderGraph about who "you" is.
 *  Own-side = the owner, their aliases, a same-household member isOwnerAddress folds in structurally, PLUS
 *  any address the OWNER has explicitly confirmed as household (the correction for a spouse the ≥2-token
 *  rule misses — e.g. a single-surname spouse on a different provider). */
export function ownSidePredicate(myEmail: string, myName: string, confirmedHousehold: readonly string[] = []): (email: string, name?: string) => boolean {
  const toks = ownerTokensOf(myEmail, myName);
  const household = new Set(confirmedHousehold.map((e) => canonicalAddress(e)));
  return (email: string, name = ''): boolean => isOwnerAddress(email, name, toks, myEmail) || household.has(canonicalAddress(email));
}

/** Legal-entity suffixes (a finite, cross-language registry — same token in any locale) + a few strong
 *  org/department tokens. A display name carrying one of these is an organization, not an individual
 *  ("Mako Innovations Ltd", "Finance Team", "Aurenic Technologies LLC"). DATA, not prose — this is the
 *  one place a person-vs-org display name is inherently lexical; the strong signals (automation headers,
 *  role address, mailbox-named-after-person) carry the rest. */
const ORG_NAME_TOKENS: ReadonlySet<string> = new Set([
  // legal-entity suffixes (international)
  'ltd', 'limited', 'llc', 'inc', 'incorporated', 'corp', 'corporation', 'company', 'plc',
  'gmbh', 'ug', 'kg', 'ag', 'sarl', 'sas', 'sasu', 'eurl', 'sci', 'snc', 'bv', 'nv', 'oy', 'aps',
  'llp', 'pte', 'pty', 'kk', 'kft', 'doo', 'sro', 'lda', 'ehf', 'tov', 'spa', 'srl',
  // strong org / department tokens
  'team', 'group', 'holdings', 'ventures', 'partners', 'capital', 'technologies', 'solutions',
  'labs', 'consulting', 'systems', 'software', 'industries', 'enterprises', 'agency',
]);

/** A 2–4 word display name that reads like an individual — not a 1-word brand, a long org name, or a
 *  name carrying a legal-entity suffix / org token. Structural + language-agnostic; the rescue path for
 *  a real person on a CUSTOM domain, and the guard that keeps "Mako Innovations Ltd" out of the person set. */
export function nameLooksPersonal(name: string): boolean {
  const words = String(name ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 4) return false;
  return !words.some((w) => ORG_NAME_TOKENS.has(w.toLowerCase().replace(/[.,()]/g, '')));
}

/** Does the email's local-part carry a token of the display name (jane.doe@, jdoe@, hrambhujun@)? Strong,
 *  language-independent evidence the mailbox belongs to that individual — not a role/brand box. The signal
 *  that makes person-vs-org robust to the inbox WINDOW: a person stays a person even when the only reply
 *  is older than the swept window (the `&& replied` gate's window-fragility, closed). */
export function localPartMatchesName(email: string, name: string): boolean {
  const local = localOf(email).replace(/[._\-+0-9]/g, '');
  if (local.length < 3) return false;
  const toks = String(name ?? '').toLowerCase().split(/\s+/).filter((t) => t.length >= 3);
  return toks.some((t) => local.includes(t) || t.includes(local));
}

// Financial role-locals (cold-start) + the money PATTERN (primary, language-independent: amount + ISO-4217).
const FINANCE_LOCAL = new Set(LEX.financeLocals);
const MONEY_RE = new RegExp(`(?:[$€£]\\s?\\d[\\d.,]{1,12})|(?:\\d[\\d.,]{1,12}\\s?(?:${LEX.currencyCodes.join('|')}|€|\\$|£))`, 'i');

/** A money signal in the local-part or any subject — coarse, structural. */
export function hasFinanceSignal(email: string, subjects: readonly string[] = []): boolean {
  if (FINANCE_LOCAL.has(localOf(email))) return true;
  return subjects.some((s) => MONEY_RE.test(s));
}

// The owner BILLING someone → a customer. The money PATTERN (amount + currency) is the primary signal; the
// invoice WORDS are the cold-start fallback (data, not inline strings).
const INVOICE_RE = new RegExp('\\b(?:' + LEX.invoiceTerms.map(esc).join('|') + ')\\b', 'i');
export function looksLikeInvoiceSubject(subject: string): boolean {
  return MONEY_RE.test(subject) || INVOICE_RE.test(subject);
}

// A bank / payment institution → 'financial' (cold-start; a registry or the model is the real authority).
const BANK_RE = domainStemRe(LEX.bankTerms);
export function isBankDomain(email: string): boolean { return BANK_RE.test(domainOf(email)); }

// A health / legal counterpart → 'sensitive' (owner-only, §10.4-a). Cold-start; the model is the authority.
// Conservative-by-design: over-flagging is the safe error (leak ≫ gap).
const HEALTH_LEGAL_RE = domainStemRe(LEX.healthLegalTerms);
export function isSensitiveDomain(email: string): boolean { return HEALTH_LEGAL_RE.test(domainOf(email)); }
