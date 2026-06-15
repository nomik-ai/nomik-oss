// test:context-cluster — content-aware context discovery (Step 5, cheap tier). Pure, zero-dep, no DB.
// Proves the TF-IDF content bridge: two people who work on the SAME thing but NEVER share a thread get
// pulled into one context — and unrelated subjects do NOT bridge (F2 — conservative). Also proves the
// layer is INERT when there are no subjects (so the structural fixtures are unaffected).
//
//   tsx test/context-cluster-test.ts

import { tokenize, idf, vectorize, cosine, topTerms } from '../src/modules/context/domain/textVector';
import { DiscoverContexts } from '../src/modules/context/application/DiscoverContexts';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

// ── unit: TF-IDF + cosine ──────────────────────────────────────────────────
console.log('\n# textVector — TF-IDF cosine over subjects');
ok(tokenize('Re: Re: Fwd: Project Atlas — invoice 1042').join(',') === 'project,atlas,invoice',
  'tokenize peels stacked Re/Fwd, drops bare numbers + short/stopwords');
{
  const corpus = [
    tokenize('Project Atlas kickoff'), tokenize('Project Atlas milestone review'),
    tokenize('Vendor invoice payment terms'), tokenize('Lunch on Friday'),
  ];
  const idfMap = idf(corpus);
  const a = vectorize(tokenize('Project Atlas timeline'), idfMap);
  const b = vectorize(tokenize('Atlas project status'), idfMap);
  const c = vectorize(tokenize('Vendor invoice payment'), idfMap);
  ok(cosine(a, b) > cosine(a, c), 'same-topic subjects are closer than off-topic ones', `aΒ=${cosine(a, b).toFixed(2)} aC=${cosine(a, c).toFixed(2)}`);
  ok(cosine(a, vectorize([], idfMap)) === 0, 'an empty (all-stopword) subject has cosine 0 — no phantom bridge');
  ok(topTerms(a, 2).includes('atlas'), 'topTerms surfaces the distinctive term');
}

// ── integration: the bridge inside DiscoverContexts ────────────────────────
// Two people on the owner's "Project Atlas" work, each on their OWN separate thread with the owner — they
// never appear together, so co-participation gives ZERO edge between them. The content bridge must merge.
const at = (l: string, d: string) => `${l}@${d}`;
const me = at('owner', 'mailbox.test');
const client = at('dana', 'client-co.com');
const contractor = at('sam', 'build-shop.io');
const subj = (s: string) => s;

const withSubjects = {
  myEmail: me, myName: 'The Owner', ownDomains: [] as string[],
  senders: [{ name: 'Dana', email: client }, { name: 'Sam', email: contractor }],
  metas: [
    { threadId: 't1', headers: { from: client, to: me, subject: subj('Project Atlas — scope and milestones') } },
    { threadId: 't2', headers: { from: contractor, to: me, subject: subj('Atlas project build estimate and milestones') } },
  ],
};
const bridged = new DiscoverContexts().discover(withSubjects);
const together = bridged.contexts.find((c) => c.emails.includes(client) && c.emails.includes(contractor));
ok(!!together, 'content bridge: two never-co-participating people on the same project land in ONE context',
  `contexts: ${bridged.contexts.map((c) => `[${c.emails.length}p ${c.label}]`).join(', ') || 'none'}`);
ok(!!together?.signature.topics?.some((t) => t === 'atlas' || t === 'project'),
  'the bridged context carries a TF-IDF topic signature', `topics: ${together?.signature.topics?.join(',') ?? '—'}`);

// Off-topic: same shape, but the two write about UNRELATED things → no bridge, no shared context.
const unrelated = {
  myEmail: me, myName: 'The Owner', ownDomains: [] as string[],
  senders: [{ name: 'Dana', email: client }, { name: 'Sam', email: contractor }],
  metas: [
    { threadId: 'u1', headers: { from: client, to: me, subject: subj('Holiday party logistics') } },
    { threadId: 'u2', headers: { from: contractor, to: me, subject: subj('Server migration runbook') } },
  ],
};
const notBridged = new DiscoverContexts().discover(unrelated);
ok(!notBridged.contexts.some((c) => c.emails.includes(client) && c.emails.includes(contractor)),
  'unrelated subjects do NOT bridge (no false merge)');

// Inert without subjects: the structural fixture (no subject headers) is unchanged — no topics, no crash.
const noSubjects = {
  myEmail: me, myName: 'The Owner', ownDomains: ['acme.com'],
  senders: [{ name: 'A', email: 'a@acme.com' }, { name: 'B', email: 'b@acme.com' }],
  metas: [
    { threadId: 's1', headers: { from: 'a@acme.com', to: `${me}, b@acme.com` } },
    { threadId: 's2', headers: { from: 'b@acme.com', to: `${me}, a@acme.com` } },
  ],
};
const structural = new DiscoverContexts().discover(noSubjects);
ok(structural.contexts.length >= 1 && structural.contexts.every((c) => c.signature.topics === undefined),
  'no subjects → content layer is inert (no topics), structural clustering unchanged');

console.log(`\n# results: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
