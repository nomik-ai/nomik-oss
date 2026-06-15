// test:context-signals — language-INDEPENDENT sender typing (the path off static dictionaries). Proves a
// sender is typed as machinery/role by EVIDENCE (RFC headers + send-only behaviour) and a school by TLD
// CONVENTION — with NO role/school WORD present — and that the word lexicons remain only a weak fallback.
//
//   tsx test/context-signals-test.ts

import { headerIsAutomated, behaviourIsAutomated, isAcademicDomain, isGovernmentDomain, extractAmounts, recurringCharge } from '../src/modules/context/domain/senderSignals';
import { buildSenderGraph } from '../src/modules/context/domain/SenderGraph';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); } };

console.log('\n# automation from RFC headers (no word match)');
ok(headerIsAutomated({ 'auto-submitted': 'auto-generated' }), 'Auto-Submitted: auto-generated → automated (RFC 3834)');
ok(headerIsAutomated({ precedence: 'bulk' }), 'Precedence: bulk → automated');
ok(headerIsAutomated({ 'list-id': '<news.x.com>' }), 'List-Id → automated');
ok(!headerIsAutomated({ 'auto-submitted': 'no' }), 'Auto-Submitted: no → NOT automated');
ok(!headerIsAutomated({ from: 'jane@acme.co' }), 'an ordinary message is not automated');

console.log('\n# automation from BEHAVIOUR (send-only, never engaged)');
ok(behaviourIsAutomated({ inbound: 9, replied: false, directOut: 0 }), 'send-only + never replied → machinery');
ok(!behaviourIsAutomated({ inbound: 9, replied: true, directOut: 0 }), 'a sender the owner replied to is NOT machinery');
ok(!behaviourIsAutomated({ inbound: 1, replied: false, directOut: 0 }), 'a single inbound is too little behaviour to type');

console.log('\n# domains by TLD convention (no word match)');
for (const d of ['mit.edu', 'ox.ac.uk', 'unimelb.edu.au', 'u-tokyo.ac.jp']) ok(isAcademicDomain(d), `${d} → academic by TLD`);
ok(!isAcademicDomain('education-blog.com'), 'a domain that merely contains "edu" as a word is NOT academic');
for (const d of ['irs.gov', 'service.gov.uk', 'impots.gouv.fr']) ok(isGovernmentDomain(d), `${d} → government by TLD`);

console.log('\n# money/subscription by PATTERN (no "invoice" word)');
ok(extractAmounts('Receipt: €49,00 charged').includes('49eur'), 'extracts a localized amount (€49,00 → 49eur)');
ok(extractAmounts('1.200,00 EUR and $2,500.00').join() === '1200eur,2500usd', 'handles EU + US thousands/decimal formats', extractAmounts('1.200,00 EUR and $2,500.00').join());
ok(recurringCharge(['Your receipt $9.99', 'Your receipt $9.99', 'Hello']), 'the SAME amount billed twice → recurring (subscription)');
ok(!recurringCharge(['Invoice €100', 'Invoice €250']), 'different amounts are not a subscription');
{
  const me = 'me@mailbox.test';
  const sub = buildSenderGraph([
    { id: 'r1', threadId: 's1', internalDate: '1', headers: { from: 'Billing <billing-x@saastool.io>', to: me, subject: 'Your receipt for $20.00', precedence: 'bulk' } },
    { id: 'r2', threadId: 's2', internalDate: '2', headers: { from: 'Billing <billing-x@saastool.io>', to: me, subject: 'Your receipt for $20.00', precedence: 'bulk' } },
    { id: 'r3', threadId: 's3', internalDate: '3', headers: { from: 'Billing <billing-x@saastool.io>', to: me, subject: 'Your receipt for $20.00', precedence: 'bulk' } },
  ], me);
  const v = sub.senders.find((s) => s.email === 'billing-x@saastool.io') as never as { relationRole: string } | undefined;
  ok(v?.relationRole === 'vendor', 'a recurring identical charge types the sender as a vendor (subscription) — no word', v?.relationRole);
}

console.log('\n# integration: an automated sender with a HUMAN-shaped From + custom domain, NO role word');
{
  // "Jordan Lee" on a custom domain would normally read as a person — but it declares itself automated.
  const me = 'me@mailbox.test';
  const auto = buildSenderGraph([{ id: 'm1', threadId: 't1', internalDate: '1', headers: { from: 'Jordan Lee <jordan.lee@notifications.acme.io>', to: me, 'auto-submitted': 'auto-generated' } }], me);
  const j = auto.senders.find((s) => s.email === 'jordan.lee@notifications.acme.io');
  ok(!!j && j.role !== 'person', 'a human-named sender that DECLARES itself automated is not typed as a person', j?.role);

  // control: the same human name WITHOUT the automation header + a reply → a real person (no role word needed)
  const human = buildSenderGraph([
    { id: 'a', threadId: 'tt', internalDate: '1', headers: { from: me, to: 'Jordan Lee <jordan.lee@studio.io>' } },
    { id: 'b', threadId: 'tt', internalDate: '2', headers: { from: 'Jordan Lee <jordan.lee@studio.io>', to: me } },
  ], me);
  const h = human.senders.find((s) => s.email === 'jordan.lee@studio.io');
  ok(!!h && h.role === 'person', 'the same human, engaged + no automation marker, types as a person', h?.role);
}

console.log(`\n# results: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
