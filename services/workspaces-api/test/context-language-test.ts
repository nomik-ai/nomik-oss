// test:context-language — the cheap-tier language detector (Principle 3). Pure, zero-dependency.
//
//   tsx test/context-language-test.ts

import { detectLanguage } from '../src/modules/context/domain/language';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string): void => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

console.log('\n# detectLanguage — per-sender subjects → ISO-639-1-ish, or und');
ok(detectLanguage(['Re: the invoice and your payment for our project']) === 'en', 'English subjects → en');
ok(detectLanguage(['Bonjour, voici la facture pour votre projet', 'Re: les détails de la commande']) === 'fr', 'French subjects → fr');
ok(detectLanguage(['Hallo, die Rechnung für Ihre Bestellung ist fertig']) === 'de', 'German → de');
ok(detectLanguage(['会議の予定についてご連絡します']) === 'ja', 'a non-Latin script is decisive → ja');
ok(detectLanguage(['Re: Re:']) === 'und', 'too little text → und (honest, never a confident guess)');
ok(detectLanguage(['Quick question']) === 'und', 'two ambiguous words → und, not a coin-flip');

console.log(`\n# results: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
