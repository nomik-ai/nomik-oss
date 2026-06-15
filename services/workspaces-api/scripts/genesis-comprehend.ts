// scripts/genesis-comprehend.ts — LIVE smoke for P3: comprehend a sample email thread via the REAL
// DeepSeek frontier tier (anthropic-compat, forced tool-use) and print the structured output. Proves
// the end-to-end structured-output integration on real model output, off CI.
//
//   # needs NOMIK_ORACLE_DEEPSEEK_KEY (copy from services/runtime-api/.env) in this service's env:
//   pnpm genesis:comprehend

import { DeepSeekComprehender } from '../src/modules/context/infrastructure/DeepSeekComprehender';
import type { ThreadText } from '../src/modules/context/application/Comprehender';

const SAMPLE: ThreadText = {
  subject: 'Re: March retainer — invoice #INV-1042',
  messages: [
    { from: 'you', date: '26 days ago', text: 'Hi Hemant, attached is the SOW v2 for the March retainer — €4,200. Let me know if anything looks off before I invoice.' },
    { from: 'Hemant <hemant@videoinnovations.example>', date: '24 days ago', text: 'Looks good, thanks Gabriel. We will get it processed on our side.' },
    { from: 'you', date: '11 days ago', text: 'Quick follow-up — invoice #INV-1042 (€4,200) was due on the 5th and I don’t think it has come through yet. Could you confirm where it stands?' },
  ],
};

(async () => {
  const c = DeepSeekComprehender.fromEnv();
  if (!c) {
    console.error('Set NOMIK_ORACLE_DEEPSEEK_KEY (copy the line from services/runtime-api/.env) to run the live smoke.');
    process.exit(1);
  }
  console.log('Comprehending a sample overdue-invoice thread via DeepSeek (anthropic-compat, forced tool-use)…\n');
  const t0 = Date.now();
  const out = await c.comprehend(SAMPLE);
  console.log(JSON.stringify(out, null, 2));
  console.log(`\n✓ structured, schema-valid comprehension in ${Date.now() - t0}ms`);
})().catch((e: Error) => { console.error('✗ comprehension failed:', e.message); process.exit(1); });
