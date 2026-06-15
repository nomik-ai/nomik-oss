// test:context-resolve — fuzzy entity resolution (Step 3, cheap tier). Pure, zero-dep. Proves the
// merge is CONSERVATIVE: a typo/initial across the SAME domain merges; a namesake on a DIFFERENT domain
// stays apart (F2 — prefer two records over a wrong merge).
//
//   tsx test/context-resolve-test.ts

import { mergeEntities } from '../src/modules/context/domain/SenderGraph';
import { jaroWinkler } from '../src/modules/context/domain/similarity';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string): void => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

const raw = (name: string, email: string) => ({
  email, domain: email.split('@')[1] ?? '', name, inbound: 1, outbound: 0, directOut: 0,
  replied: false, bulk: false, youInvoiced: false, subjects: [] as string[], firstSeen: 0, lastSeen: 0,
});

console.log('\n# Jaro-Winkler');
ok(jaroWinkler('jon smith', 'john smith') > 0.9, 'a typo scores high (jon ≈ john)');
ok(jaroWinkler('anne martin', 'jean dupont') < 0.7, 'different names score low');

console.log('\n# fuzzy merge — conservative, domain-corroborated');
const same = mergeEntities([raw('Jon Smith', 'jon@acme.co'), raw('John Smith', 'john@acme.co')]);
ok(same.length === 1 && same[0].emails.length === 2, 'near-name + SHARED domain → one entity (the typo merged)');

const diffDomain = mergeEntities([raw('Jon Smith', 'jon@acme.co'), raw('John Smith', 'john@other.co')]);
ok(diffDomain.length === 2, 'near-name but DIFFERENT domain → kept apart (no namesake over-merge)');

const diffName = mergeEntities([raw('John Smith', 'a@acme.co'), raw('John Doe', 'b@acme.co')]);
ok(diffName.length === 2, 'different names, same domain → not merged');

const exact = mergeEntities([raw('Marie Dupont', 'm1@x.co'), raw('Marie Dupont', 'm2@y.co')]);
ok(exact.length === 1, 'exact name still merges globally (unchanged) — even across domains');

console.log(`\n# results: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
