#!/usr/bin/env tsx
// INVOICING ENGINE — P5 AR-aging bucketing PURE logic (INVOICING-ENGINE-SPEC P5). No DB.
//   pnpm exec tsx test/invoicing-aging-unit-test.ts

import { daysPastDue, agingBucket, foldAging, type AgingSummary } from '../src/modules/invoicing/domain/aging';

let pass = 0, fail = 0;
const ok = (cond: boolean, msg: string, extra?: string) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg + (extra ? '  — ' + extra : '')); }
};

const ASOF = '2026-06-13';
ok(daysPastDue('2026-06-13', ASOF) === 0, 'due today → 0 days past due');
ok(daysPastDue('2026-06-03', ASOF) === 10, 'due 10 days ago → 10');
ok(daysPastDue('2026-07-13', ASOF) === -30, 'due in the future → negative');
ok(daysPastDue(null, ASOF) === 0, 'no due date → 0');

ok(agingBucket('2026-07-13', ASOF) === 'current', 'not yet due → current');
ok(agingBucket('2026-06-13', ASOF) === 'current', 'due today → current');
ok(agingBucket('2026-06-03', ASOF) === 'd1_30', '10 days over → 1-30');
ok(agingBucket('2026-05-01', ASOF) === 'd31_60', '43 days over → 31-60');
ok(agingBucket('2026-04-01', ASOF) === 'd61_90', '73 days over → 61-90');
ok(agingBucket('2026-01-01', ASOF) === 'd90_plus', '163 days over → 90+');

const acc = new Map<string, AgingSummary>();
foldAging(acc, 'EUR', 10000, '2026-06-13', ASOF);
foldAging(acc, 'EUR', 5000, '2026-05-01', ASOF);
foldAging(acc, 'USD', 3000, '2026-06-13', ASOF);
foldAging(acc, 'EUR', -100, '2026-06-13', ASOF); // non-positive balance is skipped
const eur = acc.get('EUR')!;
ok(eur.outstanding === 15000 && eur.current === 10000 && eur.d31_60 === 5000 && eur.overdue === 5000 && eur.openCount === 2, 'EUR fold — outstanding 15000, overdue 5000, 2 open', JSON.stringify(eur));
ok(acc.get('USD')!.outstanding === 3000 && acc.get('USD')!.openCount === 1, 'USD folds into its own currency summary');

console.log(`\n${fail === 0 ? '✅' : '❌'} invoicing aging-unit DoD — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
