// test:context-comprehend-whois — the EVAL ANCHOR for SOTA thread comprehension. Hermetic (FakeComprehender
// + fake graph/resolver + in-memory bodies). An anonymised ~15-message FR tenant↔landlord property dispute:
// the OWNER + a same-(compound-)surname SPOUSE, two landlords (the Lebruns), a contractor named only inside
// a body (Ravi), a forwarded syndic notice, money in MUR, and the real ball on the landlords.
//
// It proves the owner-identity split-brain is fixed and can never return:
//   1. the spouse is OWN-SIDE → the counterpart is the EXTERNAL party (a Lebrun), not the spouse;
//      and WITHOUT the predicate (the old exact-email path) the spouse WOULD be the counterpart (the bug);
//   2. ball-in-court reflects the last EXTERNAL move;
//   3. comprehension facts project onto the EXTERNAL counterpart entity (never the spouse);
//   4. fetchText passes the real per-message `from` AND the full attributed thread (history kept);
//   5. the rich schema accepts participants/counterpart and the card mapper renders who-is-who + money.
//
//   tsx test/context-comprehend-whois-test.ts

import { structuralIntent } from '../src/modules/context/application/ThreadIntent';
import type { ThreadInput } from '../src/modules/context/application/ThreadIntent';
import { ownSidePredicate, isOwnerAddress, ownerTokensOf } from '../src/modules/context/domain/mail';
import { comprehendMailbox, type EntityResolver, type GraphWriter } from '../src/modules/context/application/ComprehendMailbox';
import { FakeComprehender } from '../src/modules/context/application/Comprehender';
import type { Comprehender, ThreadText } from '../src/modules/context/application/Comprehender';
import { ThreadComprehensionSchema, type ThreadComprehension } from '../src/modules/context/domain/comprehension';
import type { ComprehensionEdge } from '../src/modules/context/application/ComprehendNeedsYou';
import { toComprehensionCard } from '../src/modules/context/application/comprehensionCard';
import type { LiveNeedsYouItem } from '../src/modules/context/application/ComprehendNeedsYou';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

// ── the cast (anonymised) ────────────────────────────────────────────────────
const OWNER = 'anil.ramphul.beejadhur@gmail.com', OWNER_NAME = 'Anil Ramphul-Beejadhur';
const SPOUSE = 'devi.ramphul.beejadhur@gmail.com', SPOUSE_NAME = 'Devi Ramphul-Beejadhur'; // same compound surname
const MARIE = 'marie@lebrun-properties.mu', MARIE_NAME = 'Marie Lebrun'; // landlord (dominant external)
const PAUL = 'paul@lebrun-properties.mu', PAUL_NAME = 'Paul Lebrun';     // landlord
const SYNDIC = 'admin@syndic-cocotiers.mu';
const DAY = 86_400_000, NOW = 1_760_000_000_000;

// ~15 messages. The SPOUSE sends the MOST (5) so the old exact-email path would crown her counterpart;
// the Lebruns are the real external party (Marie 4, Paul 2). Owner 4. Last message is from a landlord.
const cast: Array<[string, string]> = [
  [OWNER, OWNER_NAME], [MARIE, MARIE_NAME], [SPOUSE, SPOUSE_NAME], [PAUL, PAUL_NAME], [OWNER, OWNER_NAME],
  [SPOUSE, SPOUSE_NAME], [MARIE, MARIE_NAME], [SPOUSE, SPOUSE_NAME], [OWNER, OWNER_NAME], [MARIE, MARIE_NAME],
  [SPOUSE, SPOUSE_NAME], [PAUL, PAUL_NAME], [SPOUSE, SPOUSE_NAME], [OWNER, OWNER_NAME], [MARIE, MARIE_NAME],
];
const thread: ThreadInput = {
  threadId: 'T-bail',
  messages: cast.map(([fromEmail, fromName], k) => ({ fromEmail, fromName, when: NOW - (cast.length - k) * DAY, subject: 'Caution non remboursée — appartement Cocotiers', bulk: false })),
};
const ids = cast.map((_, k) => `m${k}`);
const idsByThread = new Map<string, string[]>([['T-bail', ids]]);

// The NEWEST message (Marie's, last) raw body already carries the whole quoted history — one fetch = the
// full attributed thread. It names the contractor Ravi inside the body (only here), and the spouse + owner
// in the quoted chain. distillBody(keepQuoted) keeps it all.
const NEWEST_BODY = `Bonjour, nous maintenons notre position : la caution de 45 000 MUR ne sera pas remboursée tant que l'état des lieux n'est pas signé. Le plombier Ravi doit repasser jeudi.
Le 12 octobre, Devi Ramphul-Beejadhur a écrit :
> Merci, mais la fuite dans la salle de bain n'est toujours pas réparée.
Le 10 octobre, Anil Ramphul-Beejadhur a écrit :
> Nous attendons toujours le remboursement de la caution. Cordialement, Anil`;
const bodyById = new Map<string, string>(ids.map((id) => [id, 'court message']));
bodyById.set(ids[ids.length - 1], NEWEST_BODY); // Marie's last message holds the full chain

// fakes ───────────────────────────────────────────────────────────────────
const makeGraph = (): { graph: GraphWriter; edges: ComprehensionEdge[] } => {
  const edges: ComprehensionEdge[] = [];
  return { edges, graph: { addEdge: async (e) => { edges.push(e); return { id: 'e' }; } } };
};
// Only the landlord resolves to an entity (the external counterpart). The spouse does NOT — proving facts
// land on the landlord, never the spouse. byEmail is recorded so we can assert WHO was resolved.
const resolvedEmails: string[] = [];
const resolver: EntityResolver = {
  byEmail: async (e) => { resolvedEmails.push(e); return e === MARIE ? 'rec-landlord' : null; },
  byNameOrDomain: async () => null,
};
const richComprehension: ThreadComprehension = {
  headline: 'Caution non remboursée', matter: 'remboursement de la caution du bail',
  summary: 'Les Lebrun retiennent la caution de 45 000 MUR jusqu\'à l\'état des lieux ; la balle est dans votre camp.',
  participants: [
    { name: OWNER_NAME, email: OWNER, role: 'vous', side: 'you' },
    { name: SPOUSE_NAME, email: SPOUSE, role: 'votre conjointe', side: 'you' },
    { name: MARIE_NAME, email: MARIE, role: 'propriétaire', side: 'counterparty' },
    { name: PAUL_NAME, email: PAUL, role: 'propriétaire', side: 'counterparty' },
    { name: 'Ravi', role: 'plombier', side: 'third_party' },
    { name: 'Syndic des Cocotiers', email: SYNDIC, role: 'syndic', side: 'third_party' },
  ],
  counterpart: { name: 'Marie & Paul Lebrun', role: 'propriétaires' },
  act: 'issue', state: 'blocked', urgency: 'high', whoseMove: 'you',
  money: { amount: 45000, currency: 'MUR', direction: 'owed_to_you', what: 'caution' },
  deadlines: [{ date: 'jeudi', what: 'passage du plombier' }],
  commitments: [{ who: 'Ravi', what: 'repasser réparer la fuite', due: 'jeudi' }],
  openQuestions: ['l\'état des lieux est-il signé ?'], suggestedNextAction: { kind: 'reply' },
  language: 'fr', sensitivity: 'normal',
  evidence: [{ fact: 'caution 45 000 MUR retenue', fromMessage: 'Marie Lebrun · dernier message' }],
  confidence: { overall: 0.9 },
};

(async () => {
  // 1 · owner identity — the spouse is own-side; WITH the predicate the counterpart is the landlord, WITHOUT it the spouse.
  console.log('\n# owner identity — the spouse is YOU, the landlord is the counterpart');
  const toks = ownerTokensOf(OWNER, OWNER_NAME);
  ok(isOwnerAddress(SPOUSE, SPOUSE_NAME, toks, OWNER), 'the same-(compound-)surname spouse folds into own-side (≥2 shared tokens)');
  ok(!isOwnerAddress(MARIE, MARIE_NAME, toks, OWNER), 'a landlord is NOT own-side');
  const isOwnSide = ownSidePredicate(OWNER, OWNER_NAME);

  // owner-confirmed household — a single-surname spouse on a different provider (only 1 shared token, NOT
  // folded structurally) becomes own-side once the OWNER confirms them (the correction for the ≥2-token miss).
  const SINGLE_SPOUSE = 'priya@outlook.com';
  ok(!isOwnSide(SINGLE_SPOUSE, 'Priya Sharma'), 'a single-surname spouse on another provider is NOT folded structurally (conservative)');
  ok(ownSidePredicate(OWNER, OWNER_NAME, [SINGLE_SPOUSE])(SINGLE_SPOUSE), 'once the owner CONFIRMS them as household, they are own-side');

  const sExact = structuralIntent(thread, OWNER, NOW)!; // the OLD path (exact email) — the regression
  ok(sExact.counterpartEmail === SPOUSE, 'REGRESSION (no predicate): the spouse is wrongly the counterpart', `got ${sExact.counterpartEmail}`);

  const s = structuralIntent(thread, OWNER, NOW, isOwnSide)!; // the FIX
  ok(s.counterpartEmail === MARIE, 'FIXED: the counterpart is the dominant EXTERNAL party (the landlord)', `got ${s.counterpartEmail}`);
  ok(s.counterpartEmail !== SPOUSE, 'the spouse is never the counterpart');

  // 2 · ball-in-court reflects the last EXTERNAL move (a landlord wrote last → on you).
  console.log('\n# ball-in-court');
  ok(s.ballInCourt === 'you', 'a landlord wrote last & unanswered → the ball is on you', `got ${s.ballInCourt}`);

  // 3 + 4 · run the orchestrator with a capturing fake — facts project onto the landlord; input is attributed + full.
  console.log('\n# projection + attributed input');
  let seen: ThreadText | null = null;
  const capturing: Comprehender = { comprehend: async (t) => { seen = t; return richComprehension; } };
  const { graph, edges } = makeGraph();
  const out = await comprehendMailbox({
    threads: [thread], idsByThread, owner: OWNER, ownerName: OWNER_NAME, ownerPrincipalId: 'owner-1', now: NOW,
    getBody: async (id) => bodyById.get(id) ?? '', comprehender: capturing, graph, resolver, topN: 8,
  });
  ok(out.comprehended === 1, 'the dispute thread is comprehended once');
  ok(edges.length > 0 && edges.every((e) => e.subjectRecord === 'rec-landlord'), 'facts project onto the LANDLORD entity (the external counterpart)', `subjects=${[...new Set(edges.map((e) => e.subjectRecord))].join(',')}`);
  ok(!resolvedEmails.includes(SPOUSE), 'the spouse is never resolved as the counterpart (facts never target her)', `resolved=${resolvedEmails.join(',')}`);
  ok(resolvedEmails.includes(MARIE), 'the landlord IS resolved as the counterpart');

  const st = seen as ThreadText | null;
  ok(!!st && /Marie Lebrun/.test(st.messages[0]?.from ?? '') && st.messages[0].from.includes(`<${MARIE}>`),
    'fetchText attributes the message to its REAL sender (name <email>), not "thread"', `from=${st?.messages[0]?.from}`);
  ok(!!st && /Ravi/.test(st.messages.map((m) => m.text).join('\n')) && /remboursement/.test(st.messages.map((m) => m.text).join('\n')),
    'the FULL attributed thread is passed (the contractor named in-body + the older quoted history are present)');
  ok(!!st && st.owner?.email === OWNER && st.owner?.name === OWNER_NAME, 'the owner identity is injected into the model input');

  // 5 · the rich schema validates and the card mapper renders who-is-who.
  console.log('\n# schema + card mapper');
  ok(ThreadComprehensionSchema.safeParse(richComprehension).success, 'the rich comprehension (participants + counterpart + directional money) validates');
  const item: LiveNeedsYouItem = { ...s, fromHuman: true, priority: 5, comprehension: richComprehension };
  const card = toComprehensionCard(item)!;
  ok(!!card && card.counterpart.name.includes('Lebrun'), 'the card counterpart is the landlord', `counterpart=${card?.counterpart.name}`);
  ok(card.participants.some((p) => p.name === SPOUSE_NAME && p.side === 'you'), 'the spouse renders as a participant on YOUR side (role "votre conjointe")');
  ok(card.participants.some((p) => p.role === 'plombier' && p.side === 'third_party'), 'the contractor renders as a third-party participant');
  ok(card.moneyLabel === 'MUR 45,000 · owed to you · caution', 'money renders with its direction', `got ${card.moneyLabel}`);

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
