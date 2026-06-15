// test:context-grouping — increment 1 (grouping precision). Pure, zero-dep, no DB. Proves the three
// root-cause fixes behind the "GLF Avocats" blob the cockpit rendered wrong:
//   1c  the owner (incl. a SECOND owner address with a thin display name) is excluded from members.
//   1a  a discovered context carries an aligned `people` list (name + email + domain), not raw emails.
//   1b  a matter spanning ≥2 distinct orgs is named by its TOPIC, not after one party's domain.
// The fixture mirrors the real GLF case: your lawyer (GLF) + the opposing firm (Berger) + the agency
// (MB Immobilier) + a co-buyer, one apartment-purchase matter.
//
//   tsx test/context-grouping-test.ts

import { DiscoverContexts } from '../src/modules/context/application/DiscoverContexts';
import { ownerTokensOf, isOwnerAddress, humanizeLocalPart } from '../src/modules/context/domain/mail';
import { isSystemSender } from '../src/modules/context/domain/senderSignals';
import { splitWeakBridges, type Adjacency } from '../src/modules/context/domain/community';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

// ── unit: the shared owner-address signature (1c) ──────────────────────────────
console.log('\n# owner-address signature — matches a second address by its EMAIL local part');
{
  const toks = ownerTokensOf('gabriel.klein.fr@gmail.com', 'Gabriel Klein');
  ok(isOwnerAddress('gabriel.klein.fr@gmail.com', 'Gabriel Klein', toks, 'gabriel.klein.fr@gmail.com'),
    'the connected account is the owner (exact match)');
  ok(isOwnerAddress('gabriel.klein.work@example.org', '', toks, 'gabriel.klein.fr@gmail.com'),
    'a SECOND owner address with NO display name is still the owner (local-part tokens: gabriel, klein)');
  ok(isOwnerAddress('gabrielkleinfr@gmail.com', 'gabrielkleinfr', toks, 'gabriel.klein.fr@gmail.com'),
    'the owner\'s Gmail dot-variant (gabrielkleinfr ≡ gabriel.klein.fr) is the owner (Gmail ignores dots)');
  ok(isOwnerAddress('gabriel.klein.fr+newsletter@gmail.com', '', toks, 'gabriel.klein.fr@gmail.com'),
    'the owner\'s Gmail +tag alias is the owner');
  ok(!isOwnerAddress('gabriel.dubois@acme.com', 'Gabriel Dubois', toks, 'gabriel.klein.fr@gmail.com'),
    'a namesake sharing ONE token (gabriel) is NOT the owner (≥2 required — conservative)');
  ok(!isOwnerAddress('marie@mbimmobilier.net', 'Marie Fontaine', toks, 'gabriel.klein.fr@gmail.com'),
    'an unrelated participant is not the owner');
}

// ── integration: the GLF-shaped apartment matter ──────────────────────────────
console.log('\n# DiscoverContexts — the GLF apartment blob, fixed');
const me = 'gabriel.klein.fr@gmail.com';        // the connected account (owner)
const me2 = 'gabriel.klein.work@example.org';   // a SECOND owner address — thin display name, must be excluded
const lawyer = 'g.le-faou@glf-avocats.com';     // your lawyer (GLF)
const opposing = 'at@berger-avocats.com';       // the opposing firm (Berger)
const agency = 'marie@mbimmobilier.net';        // the agency (MB Immobilier)
const coBuyer = 'monia.majcher@gmail.com';      // a real co-participant (co-buyer) — must STAY

const apartment = {
  myEmail: me, myName: 'Gabriel Klein', ownDomains: [] as string[],
  senders: [
    { name: 'Maître Le Faou', email: lawyer },
    { name: 'Berger Avocats', email: opposing },
    { name: 'Marie Fontaine', email: agency },
    { name: 'Monia Majcher', email: coBuyer },
  ],
  metas: [
    // owner's second address rides on the To of the first thread — the "YOU node wrongly included" trap
    { threadId: 't1', headers: { from: lawyer, to: `${me}, ${me2}, ${coBuyer}`, subject: 'Compromis de vente appartement' } },
    { threadId: 't2', headers: { from: opposing, to: `${me}, ${lawyer}`, subject: 'Réponse compromis vente appartement' } },
    { threadId: 't3', headers: { from: agency, to: `${me}, ${coBuyer}`, subject: 'Visite appartement vente' } },
  ],
};
const out = new DiscoverContexts().discover(apartment);
const matter = out.contexts.find((c) => c.emails.includes(lawyer)) ?? out.contexts[0];
const emailsIn = (e: string): boolean => !!matter?.people.some((p) => p.email === e);

ok(!!matter, 'the apartment matter is discovered as one context', `contexts: ${out.contexts.length}`);
// 1c — neither owner address is a member
ok(!matter?.emails.includes(me) && !matter?.people.some((p) => p.email === me), 'the owner (connected) is NOT a member');
ok(!matter?.emails.includes(me2) && !emailsIn(me2), 'the SECOND owner address is NOT a member (the YOU-node bug, fixed)');
// the real participants survive
ok(emailsIn(lawyer) && emailsIn(opposing) && emailsIn(agency), 'lawyer + opposing firm + agency are all members');
ok(emailsIn(coBuyer), 'the co-buyer (a real other person) stays a member');
// 1a — people is an aligned name+email+domain list, not raw emails
const glf = matter?.people.find((p) => p.email === lawyer);
ok(!!glf && glf.name === 'Maître Le Faou' && glf.domain === 'glf-avocats.com',
  'each person carries a resolved name + org domain (not a bare address)', `glf=${JSON.stringify(glf)}`);
const names = (matter?.people ?? []).map((p) => p.name);
ok(names.length > 0 && names.every((m) => !m.includes('@')),
  'people carry resolved names, not raw emails', `names=${names.join(', ')}`);
// 1b — a ≥2-org matter is named by its topic, not after one party
const label = (matter?.label ?? '').toLowerCase();
ok(!label.includes('glf') && !label.includes('berger') && !label.includes('avocats') && !label.includes('immobilier'),
  'the multi-org matter is NOT named after one party', `label="${matter?.label}"`);
ok(/appartement|vente|compromis|visite/.test(label),
  'the multi-org matter is named by its real-life topic (from the subjects)', `label="${matter?.label}"`);

// ── the owner's own name is never a TOPIC (it appears in every subject addressed to them) ──
console.log('\n# DiscoverContexts — owner name stripped from the topic vocabulary');
const named = new DiscoverContexts().discover({
  myEmail: me, myName: 'Gabriel Klein', ownDomains: [],
  senders: [{ name: 'Maître Le Faou', email: lawyer }, { name: 'Berger Avocats', email: opposing }],
  metas: [
    { threadId: 'g1', headers: { from: lawyer, to: `${me}, ${opposing}`, subject: 'Gabriel — signature compromis appartement' } },
    { threadId: 'g2', headers: { from: opposing, to: `${me}, ${lawyer}`, subject: 'Pour Gabriel: compromis appartement signature' } },
  ],
});
const gm = named.contexts.find((c) => c.emails.includes(lawyer));
const allTopics = (gm?.signature.topics ?? []).join(' ').toLowerCase();
ok(!allTopics.includes('gabriel') && !(gm?.label ?? '').toLowerCase().includes('gabriel'),
  'the owner first name "gabriel" is NOT a topic or in the label', `topics="${allTopics}" label="${gm?.label}"`);

// ── a gmail-HEAVY but multi-org matter is an engagement named by topic, NOT "<lawyer> & circle" ──
// (humanShare > 0.6 would flip it to a personal circle and name it after one party — the deeper GLF bug).
console.log('\n# DiscoverContexts — multi-org overrides personal (no "& circle" for a matter)');
const heavy = new DiscoverContexts().discover({
  myEmail: me, myName: 'Gabriel Klein', ownDomains: [],
  senders: [{ name: 'Maître Le Faou', email: lawyer }, { name: 'Berger Avocats', email: opposing }],
  metas: [
    { threadId: 'h1', headers: { from: lawyer, to: `${me}, alice@gmail.com, bob@gmail.com, carol@gmail.com, dave@gmail.com`, subject: 'Maison vente dossier' } },
    { threadId: 'h2', headers: { from: opposing, to: `${me}, ${lawyer}, alice@gmail.com`, subject: 'Maison vente dossier suite' } },
  ],
});
const hm = heavy.contexts.find((c) => c.emails.includes(lawyer));
ok(hm?.kind === 'engagement', 'a ≥2-org cluster is an engagement even when gmail addresses outnumber', `kind=${hm?.kind}`);
ok(!(hm?.label ?? '').toLowerCase().includes('circle') && /maison|vente|dossier/.test((hm?.label ?? '').toLowerCase()),
  'it is named by its topic, not "<a person> & circle"', `label="${hm?.label}"`);

// ── a multi-org DEAL that includes a school as a counterparty → engagement, NOT household ──
// (the "Acquisition rue Royale — École du Nord" bug: hasSchool short-circuited to household before the
//  multi-org check, filing a 5-org legal/real-estate matter under personal/household).
console.log('\n# DiscoverContexts — a school as a deal counterparty is an engagement, not household');
const schoolDeal = new DiscoverContexts().discover({
  myEmail: me, myName: 'Gabriel Klein', ownDomains: [],
  senders: [{ name: 'GaëL LE FAOU', email: lawyer }, { name: 'Coralie', email: 'coralie@stmary.edu' }, { name: 'Marie', email: agency }],
  metas: [
    { threadId: 'r1', headers: { from: lawyer, to: `${me}, coralie@stmary.edu, ${agency}`, subject: 'Acquisition rue Royale' } },
    { threadId: 'r2', headers: { from: 'coralie@stmary.edu', to: `${me}, ${lawyer}`, subject: 'Acquisition rue Royale suite' } },
  ],
});
const deal = schoolDeal.contexts.find((c) => c.emails.includes(lawyer));
ok(deal?.kind === 'engagement', 'a multi-org deal that includes a school counterparty is an ENGAGEMENT, not household', `kind=${deal?.kind}`);

// ── name humanization: no display name → a readable name, not a raw email handle ──
console.log('\n# humanizeLocalPart — "cedric.chacon" → "Cedric Chacon", never a raw handle');
ok(humanizeLocalPart('cedric.chacon') === 'Cedric Chacon', 'a dotted local-part becomes "First Last"', humanizeLocalPart('cedric.chacon'));
ok(humanizeLocalPart('tan.transports') === 'Tan Transports', 'another dotted handle humanizes', humanizeLocalPart('tan.transports'));
ok(humanizeLocalPart('pierre.tournier+invoices') === 'Pierre Tournier', 'a +tag is dropped before humanizing', humanizeLocalPart('pierre.tournier+invoices'));
ok(humanizeLocalPart('zhangyusizheng') === 'Zhangyusizheng', 'a single opaque token is just title-cased (no false split)', humanizeLocalPart('zhangyusizheng'));

// ── regression: a SINGLE-org engagement keeps its precise org label (don't topic-label everything) ──
console.log('\n# DiscoverContexts — single-org engagement keeps the org label');
const single = new DiscoverContexts().discover({
  myEmail: me, myName: 'Gabriel Klein', ownDomains: [],
  senders: [{ name: 'Dana', email: 'dana@acme.co' }, { name: 'Sam', email: 'sam@acme.co' }],
  metas: [
    { threadId: 's1', headers: { from: 'dana@acme.co', to: `${me}, sam@acme.co`, subject: 'Acme rollout plan' } },
    { threadId: 's2', headers: { from: 'sam@acme.co', to: `${me}, dana@acme.co`, subject: 'Acme rollout timeline' } },
  ],
});
const acme = single.contexts.find((c) => c.emails.includes('dana@acme.co'));
ok(acme?.label === 'Acme', 'a single-org engagement is still named after the org', `label="${acme?.label}"`);

// ── DE-NOISE: notification robots & broadcasts are not co-participation (the blob killers) ──────
console.log('\n# senderSignals.isSystemSender — notification/no-reply conventions, any language');
ok(isSystemSender('drive-shares-dm-noreply@google.com'), 'a Drive-share robot is a system sender');
ok(isSystemSender('calendar-notification@google.com'), 'a calendar notification is a system sender');
ok(isSystemSender('notifications-noreply@linkedin.com'), 'a LinkedIn notification is a system sender');
ok(isSystemSender('mailer-daemon@example.com'), 'a mailer-daemon is a system sender');
ok(!isSystemSender('gabriel.klein.fr@gmail.com'), 'a real person is NOT a system sender');
ok(!isSystemSender('g.le-faou@glf-avocats.com'), 'a real lawyer is NOT a system sender');

console.log('\n# DiscoverContexts — a notification thread does NOT bridge its recipients into a blob');
{
  const a = 'alice@acme.com', b = 'bob@globex.com'; // two UNRELATED people, only co-present on a Drive share
  const d = new DiscoverContexts().discover({
    myEmail: me, myName: 'Gabriel Klein', ownDomains: [],
    senders: [{ name: 'Alice', email: a }, { name: 'Bob', email: b }],
    metas: [
      // a Drive-share notification FROM the robot to both — must be dropped, not a co-participation loop
      { threadId: 'd1', headers: { from: 'drive-shares-dm-noreply@google.com', to: `${me}, ${a}, ${b}`, subject: 'Gabriel shared "Budget" with you' } },
    ],
  });
  const together = d.contexts.some((c) => c.emails.includes(a) && c.emails.includes(b));
  ok(!together, 'two people co-present ONLY on a Drive-share are NOT clustered together', `contexts=${d.contexts.length}`);
  const anyRobot = d.contexts.some((c) => c.emails.some((e) => e.includes('noreply')));
  ok(!anyRobot, 'the notification robot is never a member');
}

console.log('\n# DiscoverContexts — a wide BROADCAST (mass CC / AGM convocation) is not a loop');
{
  const crowd = Array.from({ length: 30 }, (_, i) => `p${i}@syndic.fr`);
  const d = new DiscoverContexts().discover({
    myEmail: me, myName: 'Gabriel Klein', ownDomains: [],
    senders: crowd.map((e, i) => ({ name: `Owner ${i}`, email: e })),
    metas: [{ threadId: 'agm', headers: { from: 'gestion@syndic.fr', to: `${me}, ${crowd.join(', ')}`, subject: 'Convocation Assemblée Générale' } }],
  });
  ok(!d.contexts.some((c) => c.size > 12), 'a 30-recipient broadcast does NOT form a 30-person cluster', `sizes=${d.contexts.map((c) => c.size).join(',')}`);
}

// ── SPLIT: a weak-bridge blob separates; a cohesive matter does not (conservative) ──────────────
console.log('\n# community.splitWeakBridges — modularity split, conservative');
{
  // two triangles (A: x1,x2,x3 / B: y1,y2,y3) joined by ONE weak bridge edge x1—y1
  const adj: Adjacency = new Map();
  const link = (a: string, b: string, w: number): void => {
    if (!adj.has(a)) adj.set(a, new Map()); if (!adj.has(b)) adj.set(b, new Map());
    adj.get(a)!.set(b, w); adj.get(b)!.set(a, w);
  };
  for (const [a, b] of [['x1', 'x2'], ['x2', 'x3'], ['x1', 'x3']] as const) link(a, b, 3);
  for (const [a, b] of [['y1', 'y2'], ['y2', 'y3'], ['y1', 'y3']] as const) link(a, b, 3);
  link('x1', 'y1', 0.2); // the accidental bridge
  const members = ['x1', 'x2', 'x3', 'y1', 'y2', 'y3'];
  const groups = splitWeakBridges(members, adj);
  ok(groups.length === 2, 'a two-clique weak-bridge blob splits into 2 matters', `groups=${groups.length}`);
  ok(groups.every((g) => g.length === 3), 'each split group is one whole clique', `sizes=${groups.map((g) => g.length).join(',')}`);

  // a single dense clique (6-node, fully connected) must NOT fragment
  const dense: Adjacency = new Map();
  const dm = ['z1', 'z2', 'z3', 'z4', 'z5', 'z6'];
  for (let i = 0; i < dm.length; i++) for (let j = i + 1; j < dm.length; j++) {
    if (!dense.has(dm[i])) dense.set(dm[i], new Map()); if (!dense.has(dm[j])) dense.set(dm[j], new Map());
    dense.get(dm[i])!.set(dm[j], 2); dense.get(dm[j])!.set(dm[i], 2);
  }
  ok(splitWeakBridges(dm, dense).length === 1, 'a cohesive dense matter is NOT fragmented (conservative)');
}

console.log(`\n# results: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
