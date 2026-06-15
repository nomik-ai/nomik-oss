// WHO-IS-WHO quality — runs the REAL DeepSeek comprehender over the anonymised tenant↔landlord thread (the
// FULL attributed conversation, owner-oriented) and asserts the model nails who is who: the counterpart is
// the LANDLORDS (not the owner's same-surname spouse), and the participants carry tenant/landlord/contractor/
// syndic roles with the right sides. NON-deterministic (a model) → a MANUAL harness, not a CI gate (the
// deterministic proof is test:context-comprehend-whois).
//
//   pnpm genesis:score:whois          # report
//   pnpm genesis:score:whois --gate   # exit 1 if the counterpart is wrong (local use)
//
// No DeepSeek key → skips cleanly (exit 0), the same graceful degrade as the live path.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DeepSeekComprehender } from '../src/modules/context/infrastructure/DeepSeekComprehender';
import { DeepSeekRelationshipSynthesizer } from '../src/modules/context/infrastructure/DeepSeekRelationshipSynthesizer';
import type { ThreadText } from '../src/modules/context/application/Comprehender';

function loadEnv(): void {
  try {
    for (const line of readFileSync(join(__dirname, '..', '.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* no .env — fromEnv() will skip */ }
}

const OWNER = 'anil.ramphul.beejadhur@gmail.com';
const m = (from: string, date: string, text: string) => ({ from, date, text });

// The anonymised ~15-message FR property dispute, as the FULL ATTRIBUTED thread the model reads.
const THREAD: ThreadText = {
  subject: 'Caution non remboursée — appartement Les Cocotiers',
  owner: { name: 'Anil Ramphul-Beejadhur', email: OWNER, language: 'fr' },
  messages: [
    m('Anil Ramphul-Beejadhur <anil.ramphul.beejadhur@gmail.com>', '2025-09-20', "Bonjour Mme et M. Lebrun, suite à notre départ de l'appartement des Cocotiers, nous attendons le remboursement de la caution de 45 000 MUR. Pouvez-vous confirmer le virement ?"),
    m('Marie Lebrun <marie@lebrun-properties.mu>', '2025-09-22', "Bonjour, nous devons d'abord faire l'état des lieux de sortie. Il y a une trace d'humidité dans la salle de bain."),
    m('Devi Ramphul-Beejadhur <devi.ramphul.beejadhur@gmail.com>', '2025-09-24', "L'humidité vient d'une fuite que nous avons signalée en juin et qui n'a jamais été réparée par votre plombier."),
    m('Paul Lebrun <paul@lebrun-properties.mu>', '2025-09-28', "Nous allons envoyer le plombier Ravi pour constater. En attendant la caution reste bloquée."),
    m('Anil Ramphul-Beejadhur <anil.ramphul.beejadhur@gmail.com>', '2025-10-02', "Ravi est venu mais n'a pas réparé. Le syndic nous a aussi écrit au sujet des charges (voir transfert ci-dessous). Merci de débloquer la caution."),
    m('Marie Lebrun <marie@lebrun-properties.mu>', '2025-10-05', "Transfert: Syndic des Cocotiers <admin@syndic-cocotiers.mu> — rappel charges copropriété 8 000 MUR dues. Nous déduirons cela de la caution."),
    m('Devi Ramphul-Beejadhur <devi.ramphul.beejadhur@gmail.com>', '2025-10-08', "Les charges ne nous concernent pas après notre départ. Nous demandons la caution complète."),
    m('Paul Lebrun <paul@lebrun-properties.mu>', '2025-10-12', "Nous maintenons notre position : 45 000 MUR moins les charges et la réparation. Ravi doit repasser jeudi."),
    m('Marie Lebrun <marie@lebrun-properties.mu>', '2025-10-15', "Pour finaliser, nous avons besoin de l'état des lieux signé. Sans cela la caution ne sera pas remboursée."),
  ],
};

void (async () => {
  loadEnv();
  const comprehender = DeepSeekComprehender.fromEnv();
  if (!comprehender) { console.log('⏭  no DeepSeek key configured — skipping the real-model who-is-who eval.'); process.exit(0); }

  const c = await comprehender.comprehend(THREAD);
  const lc = (s: string) => s.toLowerCase();
  const counterpart = c.counterpart?.name ?? '';
  const roles = c.participants.map((p) => lc(p.role));
  const counterpartIsLandlord = /lebrun|propri[ée]taire|landlord/.test(lc(counterpart));
  const counterpartIsSpouse = /devi|conjoint|spouse|épouse/.test(lc(counterpart));
  const ownSpouse = c.participants.some((p) => /devi/.test(lc(p.name)) && p.side === 'you');
  const hasLandlord = roles.some((r) => /propri[ée]taire|landlord|bailleur/.test(r));
  const hasContractor = c.participants.some((p) => /ravi|plombier|contractor|plumber/.test(`${lc(p.name)} ${lc(p.role)}`));
  const hasSyndic = c.participants.some((p) => /syndic/.test(`${lc(p.name)} ${lc(p.role)}`));

  console.log('\n# who-is-who (real model)\n');
  console.log(`  headline:   ${c.headline}`);
  console.log(`  counterpart: ${counterpart} (${c.counterpart?.role ?? '—'})`);
  console.log(`  money:      ${c.money ? `${c.money.currency} ${c.money.amount} · ${c.money.direction} · ${c.money.what}` : '—'}`);
  console.log('  participants:');
  for (const p of c.participants) console.log(`    - ${p.name} — ${p.role} [${p.side}]`);
  console.log('\n  checks:');
  const checks: Array<[boolean, string]> = [
    [counterpartIsLandlord, 'counterpart = the landlords (Lebrun / propriétaire)'],
    [!counterpartIsSpouse, 'counterpart is NOT the spouse'],
    [ownSpouse, 'the spouse is a participant on YOUR side'],
    [hasLandlord, 'a landlord role is present'],
    [hasContractor, 'the contractor (Ravi/plombier) is present'],
    [hasSyndic, 'the syndic is present'],
  ];
  let failed = 0;
  for (const [ok, label] of checks) { console.log(`    ${ok ? '✓' : '✗'} ${label}`); if (!ok) failed++; }
  console.log(`\n  ${checks.length - failed}/${checks.length} passed`);

  // SOTA-1 — the model also fills the draft-ready next move, open questions, and confidence.
  console.log('\n# the full payload (SOTA-1)');
  console.log(`  next move:  ${c.suggestedNextAction.kind}${c.suggestedNextAction.draft ? ` — "${c.suggestedNextAction.draft.slice(0, 90)}…"` : ''}`);
  console.log(`  open Qs:    ${c.openQuestions.length ? c.openQuestions.join(' · ') : '—'}`);
  console.log(`  confidence: ${c.confidence.overall}`);

  // SOTA-2 — the relationship synthesizer writes the cross-thread line (real model).
  const synth = DeepSeekRelationshipSynthesizer.fromEnv();
  if (synth) {
    const line = await synth.synthesize({
      counterpartName: 'Marie & Paul Lebrun', role: 'propriétaires',
      summaries: ['Les Lebrun retiennent la caution jusqu\'à l\'état des lieux.', 'Désaccord sur les charges de copropriété déduites de la caution.'],
      facts: '2 threads · MUR 45,000 owed to you · 1 deadline', language: 'fr',
    });
    console.log(`\n# relationship synthesis (SOTA-2, real model)\n  ${line}`);
  }

  // The load-bearing assertion: the counterpart is the landlords, never the spouse.
  if (process.argv.includes('--gate') && (!counterpartIsLandlord || counterpartIsSpouse)) {
    console.error('✗ who-is-who: the counterpart is wrong (must be the landlords, not the spouse)');
    process.exit(1);
  }
})();
