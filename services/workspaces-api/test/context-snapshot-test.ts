// test:context-snapshot — the money rollup behind the needs-you read-cache (the economic wedge). Pure.
// Owed (customer money in) · paid (vendor money out) · in-play (all) · #subscriptions · #clients — direction
// from the counterpart's relation role, amounts from the comprehended threads.
//
//   tsx test/context-snapshot-test.ts

import { moneyRollup } from '../src/modules/context/application/NeedsSnapshot';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); } };

const sender = (email: string, relationRole: string) => ({
  email, emails: [email], domain: email.split('@')[1], name: email, inbound: 1, outbound: 1, replied: true,
  bulk: false, firstSeen: 0, lastSeen: 0, role: 'organization', bucket: 'business', sensitivity: 'financial',
  relationRole, trust: 'verified-sender', human: false, noise: false, priority: 0,
});
const need = (counterpartEmail: string, amount: number, currency = 'EUR') => ({ counterpartEmail, comprehension: { money: { amount, currency } } });

const senders = [sender('ar@bigclient.co', 'customer'), sender('billing@saas.io', 'vendor'), sender('billing@tool.io', 'vendor')] as never;
const list = {
  needsYou: [need('ar@bigclient.co', 4000), need('billing@saas.io', 49), need('stranger@nowhere.co', 7), { counterpartEmail: 'x@y.co' }],
  admin: [], waitingOnThem: [], comprehended: 4, fresh: 4,
} as never;

const M = moneyRollup(senders, list);
ok(M.owed === 4000, 'owed = money on CUSTOMER threads', String(M.owed));
ok(M.paid === 49, 'paid = money on VENDOR threads', String(M.paid));
ok(M.inplay === 4056, 'in-play = all comprehended money (4000+49+7)', String(M.inplay));
ok(M.subs === 2, 'subscriptions = vendor count', String(M.subs));
ok(M.clients === 1, 'clients = distinct customers owing money', String(M.clients));
ok(M.currency === 'EUR', 'currency carried from the comprehension');

const empty = moneyRollup([] as never, { needsYou: [], admin: [], waitingOnThem: [], comprehended: 0, fresh: 0 } as never);
ok(empty.owed === 0 && empty.subs === 0 && empty.inplay === 0, 'an empty mailbox rolls up to zeros (no NaN)');

console.log(`\n# results: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
