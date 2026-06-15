// test:context-multilingual — the cheap structural dictionaries (mail.ts) across the 7 languages the
// detector covers (en·fr·de·es·it·pt·nl). The frontier tier already reads any language; this proves the
// STRUCTURAL tier (which runs over the whole mailbox, before any model) isn't blind on a German/Spanish/
// Italian mailbox: invoice words, school domains, finance role-locals and currencies are recognized.
//
//   tsx test/context-multilingual-test.ts

import { looksLikeInvoiceSubject, SCHOOL_RE, hasFinanceSignal, isRoleAddress } from '../src/modules/context/domain/mail';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string): void => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

console.log('\n# invoice subjects across languages');
for (const [s, lang] of [['Invoice #1042 attached', 'en'], ['Votre facture de mai', 'fr'], ['Rechnung Nr. 4012', 'de'], ['Factura 2026-018', 'es'], ['Fattura di marzo', 'it'], ['Fatura em anexo', 'pt'], ['Uw factuur', 'nl']] as const) {
  ok(looksLikeInvoiceSubject(s), `${lang}: "${s}" reads as an invoice`);
}
ok(looksLikeInvoiceSubject('1.200,00 CHF fällig'), 'a CHF amount is a money signal');
ok(!looksLikeInvoiceSubject('Coffee on Friday?'), 'a plain social subject is NOT an invoice');

console.log('\n# school-shaped domains (household signal)');
for (const d of ['gymnasium-muenchen.de', 'colegio-san-jose.es', 'scuola-media.it', 'escola-azul.pt', 'hochschule-berlin.de']) {
  ok(SCHOOL_RE.test(d), `${d} reads as a school`);
}
ok(!SCHOOL_RE.test('acme-consulting.com'), 'a normal company domain is not a school');

console.log('\n# finance role-locals + multilingual service accounts');
ok(hasFinanceSignal('buchhaltung@firma.de'), 'de: buchhaltung@ is a finance account');
ok(hasFinanceSignal('comptabilite@societe.fr'), 'fr: comptabilite@ is a finance account');
ok(isRoleAddress('kontakt@firma.de') && isRoleAddress('vertrieb@firma.de'), 'de: kontakt@ / vertrieb@ are role accounts');
ok(isRoleAddress('soporte@empresa.es') && isRoleAddress('atendimento@empresa.pt'), 'es/pt: soporte@ / atendimento@ are role accounts');
ok(!isRoleAddress('klaus.schmidt@firma.de'), 'a real person is not a role account');

console.log(`\n# results: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
