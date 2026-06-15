// 🟢 DOMAIN LAYER — language-INDEPENDENT sender signals. The fix for the static-dictionary smell: type a
// sender by EVIDENCE that is identical in every language — RFC automation headers, send/reply BEHAVIOUR,
// and domain/TLD conventions — not by matching words like "noreply" / "kontakt" / "ecole". The word
// lexicons in mail.ts are demoted to a weak cold-start FALLBACK behind these. "Score evidence, not words."
//
// These are the STRONG signals; mail.ts's *_RE / *_LOCAL are the weak fallback the caller ORs in. None of
// the below contains a natural-language word, so the same code types a Japanese, Portuguese or Arabic
// mailbox without a new line of source.

/** Standards-based automation markers — present in any language. Auto-Submitted (RFC 3834), Precedence,
 *  the List-* headers a mailing list / bulk sender sets, and the auto-response-suppress hint. */
export function headerIsAutomated(headers: Record<string, string>): boolean {
  const auto = (headers['auto-submitted'] || '').toLowerCase();
  if (auto && auto !== 'no') return true;                  // auto-generated / auto-replied (RFC 3834)
  const prec = (headers['precedence'] || '').toLowerCase();
  if (prec === 'bulk' || prec === 'list' || prec === 'junk') return true;
  if (headers['list-id'] || headers['list-unsubscribe']) return true;
  if (headers['x-auto-response-suppress']) return true;
  return false;
}

/** BEHAVIOUR — a send-only correspondent the owner never engages reads as machinery, in any language:
 *  it sends inbound mail, the owner never replied, and the owner never reached out to it directly. */
export function behaviourIsAutomated(s: { inbound: number; replied: boolean; directOut: number }): boolean {
  return s.inbound >= 3 && !s.replied && s.directOut === 0;
}

// A notification / no-reply mailbox by NAMING CONVENTION — the same token in every language (these are
// protocol/IT conventions, not natural-language words): no-reply, notifications, mailer/daemon, bounce,
// postmaster. Token-bounded so it catches them anywhere in the local part (drive-shares-dm-noreply,
// notifications-noreply, jobs-noreply, calendar-notification) without matching a person ("noreplied").
const SYSTEM_LOCAL_RE =
  /(?:^|[._+-])(?:no-?reply|do-?not-?reply|donotreply|notifications?|mailer|mailer-daemon|daemon|bounces?|postmaster|mailman|auto-?reply|auto-?confirm|automated)(?:[._+-]|$)/i;

/** Is this address an automated SYSTEM / notification sender (a broadcast robot, not a correspondent)?
 *  Structural + language-independent: a no-reply/notification local-part convention. Used to drop
 *  notification robots (Drive shares, calendar, LinkedIn alerts) out of the co-participation graph so they
 *  neither become "people" nor bridge unrelated recipients into one blob. The strong signal absent in this
 *  build's data (Auto-Submitted is empty in the wild) — so the FROM-local convention carries the weight. */
export function isSystemSender(email: string): boolean {
  const local = String(email ?? '').toLowerCase().split('@')[0] ?? '';
  return SYSTEM_LOCAL_RE.test(local);
}

/** A school / university by TLD CONVENTION, not vocabulary: .edu · ac.uk · edu.au · ac.jp · sch.id ·
 *  k12.* — the academic naming standard is language-independent (a German Uni is .uni-x.de OR a generic
 *  TLD, so the word fallback still helps there, but the convention catches most of the world for free). */
export function isAcademicDomain(domain: string): boolean {
  const d = (domain || '').toLowerCase();
  return /(?:\.|^)edu$|\.edu\.[a-z]{2,}$|\.ac\.[a-z]{2,}$|\.sch\.[a-z]{2,}$|\.k12\.[a-z.]{2,}$/.test(d);
}

/** A government / public-sector domain by TLD convention: .gov · gov.uk · gouv.fr · gob.es · go.jp. */
export function isGovernmentDomain(domain: string): boolean {
  return /(?:\.|^)gov$|\.gov\.[a-z]{2,}$|\.gouv\.[a-z]{2,}$|\.gob\.[a-z]{2,}$|\.go\.[a-z]{2,}$/.test((domain || '').toLowerCase());
}

// ── Money as PATTERN, not a word (the invoice/subscription killer) ───────────────────────────────────
// A money amount + currency is identical in every language; "invoice"/"facture"/"Rechnung" is not. The
// digit run allows SPACE / nbsp / narrow-nbsp thousands separators ("4 800,00 €" — the French/European +
// MUR invoice format), and must start AND end on a digit so no trailing space is captured (parseAmount
// strips the spaces). Currency codes cover the majors + the markets the product targets (MUR/INR/SGD/…).
const NUM = '(\\d[\\d.,\\u00a0\\u202f ]{0,15}\\d|\\d)';
const AMOUNT_RE = new RegExp(`(?:([$€£])\\s?${NUM})|(?:${NUM}\\s?(eur|usd|gbp|chf|sek|nok|dkk|pln|czk|mur|inr|aud|cad|jpy|zar|sgd|hkd|aed)\\b)`, 'gi');
const SYMBOL_CCY: Record<string, string> = { $: 'usd', '€': 'eur', '£': 'gbp' };

/** Parse a localized amount string to a number — the LAST separator with two trailing digits is the
 *  decimal (handles "1.200,00" and "1,200.00" alike); the rest are thousands separators. */
function parseAmount(raw: string): number {
  let s = raw.replace(/\s/g, '');
  const dec = s.match(/[.,](\d{2})$/);
  s = dec ? s.slice(0, -3).replace(/[.,]/g, '') + '.' + dec[1] : s.replace(/[.,]/g, '');
  return parseFloat(s) || 0;
}

/** Every (amount, currency) money token in a text, normalized for comparison ("€49,00" → "49eur"). */
export function extractAmounts(text: string): string[] {
  const out: string[] = [];
  for (const m of (text || '').matchAll(AMOUNT_RE)) {
    const ccy = (m[4] ? m[4] : m[1] ? SYMBOL_CCY[m[1]] : '').toLowerCase();
    const amt = parseAmount(m[2] ?? m[3] ?? '');
    if (amt > 0) out.push(`${amt}${ccy}`);
  }
  return out;
}

/** A recurring IDENTICAL charge across a sender's subjects = a subscription / SaaS vendor — a behaviour
 *  signal, language-independent. The same amount billed twice or more is the tell (no "invoice" word needed). */
export function recurringCharge(subjects: readonly string[]): boolean {
  const counts = new Map<string, number>();
  for (const s of subjects) for (const a of extractAmounts(s)) {
    const n = (counts.get(a) ?? 0) + 1;
    if (n >= 2) return true;
    counts.set(a, n);
  }
  return false;
}
