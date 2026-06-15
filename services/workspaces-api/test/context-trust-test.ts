// test:context-trust — verify-origin (Step 2) wired onto the live sweep. buildSenderGraph now reads the
// Authentication-Results header → each sender carries a DKIM/SPF/DMARC trust tier (the d= identity, NOT
// the spoofable From). Plus the sensitivity tiers: a bank → 'financial', a health/legal counterpart →
// 'sensitive' (owner-only). Pure; inert (unverified) when no auth header is present.
//
//   tsx test/context-trust-test.ts

import { buildSenderGraph } from '../src/modules/context/domain/SenderGraph';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

const me = 'me@mailbox.test';
let n = 0;
const msg = (headers: Record<string, string>) => ({ id: 'm' + (++n), threadId: 't' + n, internalDate: '1700000000000', headers });
const find = (g: { senders: Array<{ email: string }> }, email: string) => g.senders.find((s) => s.email === email) as never as { trust: string; sensitivity: string } | undefined;

const AR_PASS = 'mx.google.com; dkim=pass header.d=acme.co; spf=pass; dmarc=pass';
const AR_DKIM_ONLY = 'mx.google.com; dkim=pass header.d=known.co; spf=pass; dmarc=none';
const AR_FAIL = 'mx.google.com; dkim=fail header.d=evil.co; spf=fail; dmarc=fail';

console.log('\n# verify-origin trust tier per sender');
{
  const g = buildSenderGraph([msg({ from: 'Jane <jane@acme.co>', to: me, 'authentication-results': AR_PASS })], me);
  ok(find(g, 'jane@acme.co')?.trust === 'verified-sender', 'DKIM+DMARC pass → verified-sender', find(g, 'jane@acme.co')?.trust);
}
{
  const g = buildSenderGraph([msg({ from: 'Bob <bob@known.co>', to: me, 'authentication-results': AR_DKIM_ONLY })], me);
  ok(find(g, 'bob@known.co')?.trust === 'known', 'DKIM pass, no DMARC → known (authenticated, not verified)');
}
{
  const g = buildSenderGraph([msg({ from: 'CEO <ceo@bigco.com>', to: me, 'authentication-results': AR_FAIL })], me);
  ok(find(g, 'ceo@bigco.com')?.trust === 'suspected-spoof', 'DKIM/DMARC fail → suspected-spoof (the spoof signal)');
}
{
  const g = buildSenderGraph([msg({ from: 'Ann <ann@nohdr.co>', to: me })], me);
  ok(find(g, 'ann@nohdr.co')?.trust === 'unverified', 'no Authentication-Results → unverified (inert)');
}
{ // best-trust: a sender who EVER verifies is trusted, even with one failing message
  const g = buildSenderGraph([
    msg({ from: 'Lee <lee@acme.co>', to: me, 'authentication-results': AR_FAIL }),
    msg({ from: 'Lee <lee@acme.co>', to: me, 'authentication-results': AR_PASS }),
  ], me);
  ok(find(g, 'lee@acme.co')?.trust === 'verified-sender', 'best verdict wins across messages (one fail does not condemn a verified sender)');
}

console.log('\n# DKIM-keyed ER — a spoofed sender is never fused into the real namesake');
{
  const g = buildSenderGraph([
    msg({ from: 'Jane Doe <jane@acme.co>', to: me, 'authentication-results': AR_PASS }),
    msg({ from: 'Jane Doe <jane@phish.co>', to: me, 'authentication-results': AR_FAIL }),
  ], me);
  const janes = g.senders.filter((s) => /jane/i.test(s.name || ''));
  ok(janes.length === 2, 'the verified Jane and the spoofed Jane stay TWO records (resolution keys on the verified identity, not the From)', `got ${janes.length}`);
}

console.log('\n# sensitivity tiers (bank → financial · health/legal → sensitive)');
{
  const g = buildSenderGraph([msg({ from: 'Revolut <no-reply@revolut.com>', to: me })], me);
  ok(find(g, 'no-reply@revolut.com')?.sensitivity === 'financial', 'a bank/payment domain → financial', find(g, 'no-reply@revolut.com')?.sensitivity);
}
{
  const g = buildSenderGraph([msg({ from: 'Dr Smith <contact@clinique-paris.fr>', to: me })], me);
  ok(find(g, 'contact@clinique-paris.fr')?.sensitivity === 'sensitive', 'a health/legal domain → sensitive (owner-only)', find(g, 'contact@clinique-paris.fr')?.sensitivity);
}
{
  const g = buildSenderGraph([msg({ from: 'Acme <hi@acme-consulting.com>', to: me })], me);
  ok(find(g, 'hi@acme-consulting.com')?.sensitivity === 'normal', 'a normal company is neither (no false sensitive/financial)');
}

console.log(`\n# results: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
