// test:context-replyto — Reply-To header mining (Step 1/3). Pure buildSenderGraph. A no-reply / role From
// that carries a `Reply-To:` to a real individual reveals the HUMAN behind the automation — they should
// surface as a contact, not be lost as bulk noise. Conservative: only mined when From is role AND Reply-To
// is an individual; never double-counts normal mail; inert when there is no Reply-To header.
//
//   tsx test/context-replyto-test.ts

import { buildSenderGraph } from '../src/modules/context/domain/SenderGraph';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

const me = 'me@mailbox.test';
let n = 0;
const msg = (headers: Record<string, string>) => ({ id: 'm' + (++n), threadId: 't' + n, internalDate: '1700000000000', headers });
const has = (g: { senders: Array<{ email: string }> }, email: string): boolean => g.senders.some((s) => s.email === email);

// 1 · a human Reply-To behind a no-reply From surfaces as a contact.
{
  const g = buildSenderGraph([
    msg({ from: 'Acme Notifications <notifications@acme.com>', to: me, 'reply-to': 'Jane Doe <jane@acme.com>' }),
    msg({ from: 'Acme Notifications <notifications@acme.com>', to: me, 'reply-to': 'Jane Doe <jane@acme.com>' }),
  ], me);
  ok(has(g, 'jane@acme.com'), 'the human Reply-To behind a no-reply is a real contact', g.senders.map((s) => s.email).join(','));
}

// 2 · no Reply-To → no phantom contact (the layer is inert).
{
  const g = buildSenderGraph([msg({ from: 'notifications@acme.com', to: me })], me);
  ok(!has(g, 'jane@acme.com') && g.senders.some((s) => s.email === 'notifications@acme.com'),
    'without a Reply-To nothing extra is invented');
}

// 3 · a NORMAL individual From with a Reply-To is NOT double-counted (only role Froms are mined).
{
  const g = buildSenderGraph([msg({ from: 'Bob <bob@acme.com>', to: me, 'reply-to': 'Bob Alt <bob-alt@acme.com>' })], me);
  ok(!has(g, 'bob-alt@acme.com'), 'a normal From’s Reply-To is ignored (no double-count)');
}

// 4 · a role Reply-To is not promoted — only a real individual is.
{
  const g = buildSenderGraph([msg({ from: 'no-reply@acme.com', to: me, 'reply-to': 'support@acme.com' })], me);
  ok(!has(g, 'support@acme.com'), 'a role Reply-To stays noise (only an individual is surfaced)');
}

console.log(`\n# results: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
