// ENRICHMENT + DOSSIER quality — runs the REAL DeepSeek over (1) a handful of well-known org domains and
// asserts the company enricher names them + says what they are TO the owner, and (2) a synthetic engagement
// and asserts the dossier synthesizer writes a specific "where it stands + next move" (not a template).
// NON-deterministic (a model) → a MANUAL harness, not a CI gate (the deterministic proof is
// test:context-enrich + test:context-dossier).
//
//   pnpm genesis:score:enrich          # report
//   pnpm genesis:score:enrich --gate   # exit 1 if a well-known company is mis-identified (local use)
//
// No DeepSeek key → skips cleanly (exit 0), the same graceful degrade as the live path.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DeepSeekCompanyEnricher } from '../src/modules/context/infrastructure/DeepSeekCompanyEnricher';
import { DeepSeekDossierSynthesizer } from '../src/modules/context/infrastructure/DeepSeekDossierSynthesizer';

function loadEnv(): void {
  try {
    for (const line of readFileSync(join(__dirname, '..', '.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* no .env — fromEnv() will skip */ }
}

// Well-known org domains with the coarse type the sweep's typer would assign + a couple of real subjects.
// `expect` = a regex the legalName OR functionInLife must satisfy (the model's public knowledge of the brand).
const DOMAINS: Array<{ domain: string; type: string; samples: string[]; expect: RegExp; label: string }> = [
  { domain: 'paypal.com', type: 'financial', samples: ['Receipt for your payment', 'Your account statement'], expect: /paypal/i, label: 'PayPal → a payments company' },
  { domain: 'stripe.com', type: 'financial', samples: ['Your Stripe payout', 'Invoice paid'], expect: /stripe|payment|fintech/i, label: 'Stripe → payments infrastructure' },
  { domain: 'github.com', type: 'saas', samples: ['[GitHub] A new sign-in', 'Your repositories'], expect: /github|software|developer|code/i, label: 'GitHub → developer platform' },
  { domain: 'aws.amazon.com', type: 'saas', samples: ['Your AWS bill', 'EC2 maintenance'], expect: /amazon|aws|cloud/i, label: 'AWS → cloud provider' },
];

void (async () => {
  loadEnv();
  const enricher = DeepSeekCompanyEnricher.fromEnv();
  if (!enricher) { console.log('⏭  no DeepSeek key configured — skipping the real-model enrichment eval.'); process.exit(0); }

  console.log('\n# company enrichment (real model)\n');
  const checks: Array<[boolean, string]> = [];
  for (const d of DOMAINS) {
    const e = await enricher.enrich({ domain: d.domain, type: d.type, samples: d.samples });
    const blob = `${e?.legalName ?? ''} ${e?.functionInLife ?? ''} ${e?.industry ?? ''}`.trim();
    const hit = !!e && d.expect.test(blob);
    checks.push([hit, d.label]);
    console.log(`  ${hit ? '✓' : '✗'} ${d.domain.padEnd(18)} → ${e ? `${e.legalName ?? '—'} · ${e.functionInLife ?? '—'} · ${e.industry ?? '—'} · ${e.country ?? '—'}` : '(null)'}`);
  }
  const failed = checks.filter(([ok]) => !ok).length;
  console.log(`\n  ${checks.length - failed}/${checks.length} well-known companies identified`);

  // The dossier synthesizer over a synthetic engagement — must be SPECIFIC (mention the party/the money), not
  // a generic "review this" template.
  const synth = DeepSeekDossierSynthesizer.fromEnv();
  if (synth) {
    const d = await synth.synthesize({
      label: 'Fintech build — TRG UK engagement',
      people: [{ name: 'James Whitlock', role: 'client (TRG UK)' }, { name: 'Priya Nair', role: 'your delivery lead' }],
      money: ['£18,000 owed to you — final milestone invoice, 12 days overdue'],
      deadlines: ['UAT sign-off due 2026-06-20'],
      documents: ['Invoice_2041.pdf · invoice', 'MSA_TRG_signed.pdf · contract'],
      mentions: ['Sandeep Rao (TRG procurement)'],
      summaries: [
        'TRG approved the pilot; final milestone delivered and invoiced.',
        'James flagged a UAT defect on export; Priya shipped a fix awaiting sign-off.',
        'Invoice #2041 (£18,000) is past its 30-day term.',
      ],
    });
    const blob = `${d.whereItStands} ${d.nextMove}`.toLowerCase();
    const specific = /trg|whitlock|18[,.]?000|invoice|uat|sign-?off|milestone/.test(blob);
    const notEmpty = d.whereItStands.length > 40 && d.nextMove.length > 10;
    checks.push([specific, 'dossier names the engagement specifics (party/money/UAT), not a template']);
    checks.push([notEmpty, 'dossier whereItStands + nextMove are substantive']);
    console.log('\n# engagement dossier (real model)\n');
    console.log(`  whereItStands: ${d.whereItStands}`);
    console.log(`  nextMove:      ${d.nextMove}`);
    console.log(`  ${specific ? '✓' : '✗'} specific to this engagement   ${notEmpty ? '✓' : '✗'} substantive`);
  }

  const total = checks.length, totalFailed = checks.filter(([ok]) => !ok).length;
  console.log(`\n# overall: ${total - totalFailed}/${total} passed`);

  // Gate (local): every well-known company must be identified. The model occasionally nulls a field, so we
  // gate only on the brand being recognised somewhere in the payload — not on every sub-field.
  if (process.argv.includes('--gate') && checks.slice(0, DOMAINS.length).some(([ok]) => !ok)) {
    console.error('✗ enrichment: a well-known company was mis-identified');
    process.exit(1);
  }
})();
