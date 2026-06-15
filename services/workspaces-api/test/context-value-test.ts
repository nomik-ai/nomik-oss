// test:context-value — value-weighted needs-you ranking (Q5 "what's gone cold"). Pure. A VALUABLE
// counterpart (customer / you-invoiced / vendor) lifts a thread's priority so a high-stakes thread that
// went QUIET still rises into the distilled set that gets comprehended — instead of being buried under
// trivial-but-recent noise. Proves salienceFromSenders + that salience flips the ranking.
//
//   tsx test/context-value-test.ts

import { salienceFromSenders } from '../src/modules/context/application/ComprehendMailbox';
import { classifyThreadIntents, type ThreadInput } from '../src/modules/context/application/ThreadIntent';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

const me = 'me@mailbox.test';
const sender = (email: string, relationRole: string) => ({
  email, emails: [email], domain: email.split('@')[1], name: email, inbound: 1, outbound: 1, replied: true,
  bulk: false, firstSeen: 0, lastSeen: 0, role: 'person', bucket: 'business', sensitivity: 'normal',
  relationRole, human: true, noise: false, priority: 0,
});

// salienceFromSenders — a customer outweighs a vendor outweighs a stranger.
{
  const sal = salienceFromSenders([
    sender('cust@acme.co', 'customer'), sender('vend@tools.io', 'vendor'), sender('pal@x.co', 'personal'),
  ] as never);
  ok(sal('cust@acme.co') > sal('vend@tools.io') && sal('vend@tools.io') > 0, 'customer > vendor > 0');
  ok(sal('stranger@nowhere.co') === 0, 'an unknown sender has zero value');
  ok(sal('CUST@ACME.CO') > 0, 'lookup is case-insensitive');
}

// The ranking flip: a valuable CUSTOMER thread gone quiet (idle 60d) vs a trivial STRANGER thread today.
const now = 100 * 86_400_000;
const day = 86_400_000;
const cust = 'ar@bigclient.co', rando = 'newsletter-guy@blog.co';
const threads: ThreadInput[] = [
  { threadId: 'cold-but-valuable', messages: [
    { fromEmail: me, when: now - 61 * day }, { fromEmail: cust, when: now - 60 * day }, // customer wrote last, 60d ago
  ] },
  { threadId: 'fresh-but-trivial', messages: [
    { fromEmail: me, when: now - 2 * day }, { fromEmail: rando, when: now - 1 * day }, // stranger wrote last, 1d ago
  ] },
];

const noValue = classifyThreadIntents(threads, me, now);
const withValue = classifyThreadIntents(threads, me, now, { salienceOf: salienceFromSenders([sender(cust, 'customer')] as never) });

ok(noValue[0].threadId === 'fresh-but-trivial', 'without value: the recent trivial thread ranks first (recency wins)', noValue.map((t) => t.threadId).join(','));
ok(withValue[0].threadId === 'cold-but-valuable', 'WITH value: the dormant CUSTOMER thread is lifted to the top → it gets comprehended (Q5 closed)', withValue.map((t) => t.threadId).join(','));

console.log(`\n# results: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
