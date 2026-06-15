// 🔵 APPLICATION LAYER — B3 Context Genesis: thread intent + the needs-you ranking (CONTEXT-GENESIS
// §engagement; the G7 "what needs you" surface). Clean, typed re-implementation of the POC's
// `poc/context-genesis/intent.mjs` + `scripts/genesis-engagement.mjs` — the STRUCTURAL + PRIORITY core
// only. No LLM, no I/O: this layer is deterministic and testable.
//
// A conversation isn't just "who" — it has a DIRECTION (you reached out vs they reached in), a
// BALL-IN-COURT (who owes the next reply), STALENESS (idle days), and — derived — a PRIORITY. The point
// (§5 of the spec): turn the mailbox from a description into an action list, ranked.
//
// Cost cascade (faithful to the POC): direction · ball-in-court · staleness are STRUCTURAL (free, from
// who-sent-first / who-sent-last / how-long-ago). The semantic axes (act · state · valence) need one
// batched model read — they are an OPTIONAL injected enrichment here (the LLM lives in the runtime, not
// the data layer). Priority degrades gracefully to structural-only when semantics are absent.
//
// F5 floor — a HUMAN reach-in outranks an automated/transactional notice. We learn human-vs-service
// from the caller's `isHuman` predicate (the model's sender typing), NOT a static no-reply list.

const DAY_MS = 86_400_000;

/** One message in a thread (headers-derived; never a body). `when` = ms since epoch. */
export interface ThreadMessage {
  fromEmail: string;
  fromName?: string;
  when: number;
  subject?: string;
  snippet?: string;
  bulk?: boolean; // List-Id / List-Unsubscribe present → not a conversation
  rfc822?: string; // the RFC-822 Message-ID header → a stable Gmail deep-link (#search/rfc822msgid:…)
}

export interface ThreadInput {
  threadId: string;
  messages: ThreadMessage[];
}

/** The semantic axes the structure can't give — supplied by an upstream (batched) classifier, or omitted. */
export interface SemanticAxes {
  act?: 'request' | 'question' | 'fyi' | 'proposal' | 'commitment' | 'issue' | 'scheduling' | 'transaction' | 'social';
  state?: 'open' | 'waiting' | 'blocked' | 'resolved' | 'dormant';
  valence?: 'positive' | 'neutral' | 'tense';
  urgency?: 'low' | 'medium' | 'high';
}

export type Direction = 'reach-out' | 'reach-in';
export type BallInCourt = 'you' | 'them';

export interface ThreadIntent extends SemanticAxes {
  threadId: string;
  subject: string;
  counterpartEmail: string;
  counterpartName: string;
  direction: Direction;
  ballInCourt: BallInCourt; // who owes the next reply (last writer was the other party → you)
  idleDays: number;
  messageCount: number;
  fromHuman: boolean;
  priority: number;
  sourceMessageId?: string; // the newest message's RFC-822 id → "open the source in Gmail" (deep-link)
}

export interface RankInputs {
  /** F5 — is the counterpart a human (vs an automated/transactional service)? Default: assume human. */
  isHuman?: (email: string) => boolean;
  /** Optional salience bump (e.g. a pinned/important counterpart). */
  salienceOf?: (email: string) => number;
  /** Per-thread semantic axes, keyed by threadId — the optional LLM enrichment. */
  semantics?: Record<string, SemanticAxes>;
  /** Is this address on the OWNER'S side (the owner, an alias, or a same-household member)? Built from
   *  mail.isOwnerAddress so ThreadIntent agrees with the rest of the module about who "you" is — without
   *  it, a same-surname spouse is mistaken for the counterpart (the owner-identity split-brain). When
   *  omitted, falls back to exact-email owner match (back-compat for the existing structural callers). */
  isOwnSide?: (email: string, name?: string) => boolean;
}

// ── Structural axes (free — no LLM) ─────────────────────────────────────────

/** Reduce a thread's messages to its structural intent. Returns null for a non-conversation
 *  (bulk-only, owner-only/drafts, or empty) — those never appear in the needs-you list.
 *  `isOwnSide` decides who counts as "you" (owner + aliases + household); when omitted, exact-email. */
export function structuralIntent(thread: ThreadInput, ownerEmail: string, now: number, isOwnSide?: (email: string, name?: string) => boolean): Omit<ThreadIntent, keyof SemanticAxes | 'priority' | 'fromHuman'> | null {
  const owner = ownerEmail.toLowerCase();
  const own = (email: string, name?: string): boolean => (isOwnSide ? isOwnSide(email, name) : email === owner);
  const msgs = thread.messages
    .filter((m) => m.fromEmail && !m.bulk)
    .map((m) => ({ ...m, fromEmail: m.fromEmail.toLowerCase() }))
    .sort((a, b) => a.when - b.when);
  if (msgs.length === 0) return null;

  const first = msgs[0];
  const last = msgs[msgs.length - 1];

  // Primary counterpart = the EXTERNAL (non-own-side) party who sent the most messages. Using isOwnSide —
  // not exact email — keeps the owner's spouse/alias out of the counterpart slot (the split-brain fix).
  const freq = new Map<string, { email: string; name: string; n: number }>();
  for (const m of msgs) {
    if (own(m.fromEmail, m.fromName)) continue;
    const e = freq.get(m.fromEmail) ?? { email: m.fromEmail, name: m.fromName ?? '', n: 0 };
    e.n += 1;
    if (m.fromName && !e.name) e.name = m.fromName;
    freq.set(m.fromEmail, e);
  }
  const counterpart = [...freq.values()].sort((a, b) => b.n - a.n)[0];
  if (!counterpart) return null; // owner-side-only thread (drafts / within-household) — not a conversation

  return {
    threadId: thread.threadId,
    subject: cleanSubject(last.subject || first.subject || ''),
    counterpartEmail: counterpart.email,
    counterpartName: counterpart.name || counterpart.email,
    direction: own(first.fromEmail, first.fromName) ? 'reach-out' : 'reach-in',
    ballInCourt: own(last.fromEmail, last.fromName) ? 'them' : 'you', // own side wrote last → on them; external wrote last & unanswered → on you
    idleDays: Math.max(0, Math.round((now - last.when) / DAY_MS)),
    messageCount: msgs.length,
    sourceMessageId: last.rfc822, // the newest message → the card's "open in Gmail" deep-link
  };
}

// ── Priority (derived, not asked) ────────────────────────────────────────────

const ACT_WEIGHT: Record<NonNullable<SemanticAxes['act']>, number> = {
  issue: 3, request: 2, question: 2, scheduling: 1, transaction: 1, commitment: 1, proposal: 1, fyi: 0, social: 0,
};
const STATE_WEIGHT: Record<NonNullable<SemanticAxes['state']>, number> = {
  blocked: 2, waiting: 1, open: 0, resolved: -2, dormant: -2,
};

/** PRIORITY — waiting-on-you × actionable-act × not-resolved × recency × who-it-is. A thread where a
 *  HUMAN waits on you outranks an automated "action required" notice (F5). Deterministic. */
export function priorityOf(intent: Omit<ThreadIntent, 'priority'>, salienceOf?: (email: string) => number): number {
  let p = 0;
  if (intent.ballInCourt === 'you') p += 3;
  if (intent.act) p += ACT_WEIGHT[intent.act];
  if (intent.state) p += STATE_WEIGHT[intent.state];
  if (intent.valence === 'tense') p += 1;
  if (intent.urgency === 'high') p += 2; else if (intent.urgency === 'medium') p += 1;
  p += Math.max(0, 2 - intent.idleDays / 14); // the last ~2 weeks weigh up
  if (!intent.fromHuman) p -= 3.5; // an automated notification ranks below a person (F5 isHuman)
  p += salienceOf?.(intent.counterpartEmail) ?? 0;
  return Math.round(p * 100) / 100;
}

/** The full pipeline: threads → structural intent → (optional) semantics → priority, sorted desc. */
export function classifyThreadIntents(threads: ThreadInput[], ownerEmail: string, now: number, inputs: RankInputs = {}): ThreadIntent[] {
  const out: ThreadIntent[] = [];
  for (const t of threads) {
    const s = structuralIntent(t, ownerEmail, now, inputs.isOwnSide);
    if (!s) continue;
    const sem = inputs.semantics?.[t.threadId] ?? {};
    const fromHuman = inputs.isHuman ? inputs.isHuman(s.counterpartEmail) : true;
    const partial: Omit<ThreadIntent, 'priority'> = { ...s, ...sem, fromHuman };
    out.push({ ...partial, priority: priorityOf(partial, inputs.salienceOf) });
  }
  return out.sort((a, b) => b.priority - a.priority);
}

// ── The needs-you ranking (G7 — across both worlds, human-first) ─────────────

export interface NeedsYouList {
  /** Ball in YOUR court, from a human — the real reach-ins, ranked. */
  needsYou: ThreadIntent[];
  /** Ball in your court, but automated/transactional — actionable, ranked BELOW people (F5). */
  admin: ThreadIntent[];
  /** You replied; the ball is in their court — informational. */
  waitingOnThem: ThreadIntent[];
}

const isOpen = (t: ThreadIntent): boolean => t.state !== 'resolved' && t.state !== 'dormant';

/** Split + rank the intents into the needs-you surface. Human reach-ins where the ball is in your
 *  court rank first; automated notices are demoted; resolved/dormant threads drop out. */
export function rankNeedsYou(intents: ThreadIntent[]): NeedsYouList {
  const byPriority = (a: ThreadIntent, b: ThreadIntent): number => b.priority - a.priority || b.idleDays - a.idleDays;
  const onYou = intents.filter((t) => t.ballInCourt === 'you' && isOpen(t));
  return {
    needsYou: onYou.filter((t) => t.fromHuman).sort(byPriority),
    admin: onYou.filter((t) => !t.fromHuman).sort(byPriority),
    waitingOnThem: intents.filter((t) => t.ballInCourt === 'them' && isOpen(t)).sort((a, b) => b.idleDays - a.idleDays),
  };
}

function cleanSubject(s: string): string {
  return s.replace(/^(re|fwd|fw|tr)\s*:\s*/gi, '').trim();
}
