#!/usr/bin/env tsx
// INVOICING ENGINE — partial credit notes NET the invoice balance (INVOICING-ENGINE-SPEC §15.5).
// A full credit voids; a PARTIAL credit must reduce balance_due (and the AR it's owed). Standalone so it
// doesn't ride the broad engine E2E. Uses the current CreateDraftResult API ({ invoice, deduped }).
//   SUPERUSER_DATABASE_URL=postgres://... pnpm exec tsx test/invoicing-credit-netting-test.ts

import 'dotenv/config';
import pg from 'pg';
import winston from 'winston';
import { Database } from '@nomik/platform';
import { PostgresInvoicingRepository } from '../src/modules/invoicing/infrastructure/PostgresInvoicingRepository';
import { CreateDraftInvoice } from '../src/modules/invoicing/application/CreateDraftInvoice';
import { FinalizeInvoice } from '../src/modules/invoicing/application/FinalizeInvoice';
import { RecordPayment } from '../src/modules/invoicing/application/RecordPayment';
import { IssueCreditNote } from '../src/modules/invoicing/application/IssueCreditNote';
import { PassthroughTaxProvider } from '../src/modules/invoicing/domain/ports';

const SU = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';
let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra?: string) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? '  — ' + extra : '')); } };
const su = new pg.Client({ connectionString: SU });
const log = winston.createLogger({ silent: true });
const db = new Database({ host: process.env.POSTGRES_HOST || 'localhost', port: parseInt(process.env.POSTGRES_PORT || '15432'), database: process.env.POSTGRES_DB || 'agentworkspace_auth', username: process.env.POSTGRES_USER || 'agentworkspace_app', password: process.env.POSTGRES_PASSWORD || 'postgres', assertLeastPrivilege: true } as any, log);

async function main() {
  await su.connect(); await db.connect();
  const wsId = crypto.randomUUID();
  const owner = (await su.query(`INSERT INTO auth.users (email, display_name, password_hash) VALUES ('credit-netting@test.local','CN','x') ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`)).rows[0];
  await su.query(`SELECT set_config('app.current_workspace',$1,false)`, [wsId]);
  await su.query(`INSERT INTO workspace.workspaces (id,name,owner_id) VALUES ($1,'credit-netting',$2)`, [wsId, owner.id]);
  await su.query(`SELECT set_config('app.current_workspace','',false)`);
  try {
    const repo = new PostgresInvoicingRepository(db, log);
    const create = new CreateDraftInvoice(repo, new PassthroughTaxProvider());
    const finalize = new FinalizeInvoice(repo);
    const pay = new RecordPayment(repo);
    const credit = new IssueCreditNote(repo);
    await db.runInWorkspace({ workspaceId: wsId }, async () => {
      // €1,000 invoice (no VAT), finalized
      const { invoice: draft } = await create.execute({ currency: 'EUR', customerName: 'Acme', lines: [{ description: 'Work', quantity: 1, unitPriceMinor: 100000 }] });
      const fin = await finalize.execute(draft.id);
      ok(fin.totalMinor === 100000 && fin.balanceDueMinor === 100000, 'finalized: total 100000, balance 100000', `${fin.totalMinor}/${fin.balanceDueMinor}`);

      // PARTIAL credit €300 → does NOT void; balance nets to €700
      await credit.execute(fin.id, { amountMinor: 30000, reason: 'partial refund' });
      const afterCredit = await repo.getInvoice(fin.id);
      ok(afterCredit!.creditedMinor === 30000, 'partial credit → creditedMinor = 30000', String(afterCredit!.creditedMinor));
      ok(afterCredit!.balanceDueMinor === 70000, 'partial credit NETS the balance → 70000', String(afterCredit!.balanceDueMinor));
      ok(afterCredit!.status !== 'void', 'a PARTIAL credit does NOT void the invoice', afterCredit!.status);

      // AR aging must net the credit too — the open invoice owes €700, not €1,000
      const aging = await repo.getAraging('2026-06-13');
      const eur = aging.find((a) => a.currency === 'EUR');
      ok(eur?.outstanding === 70000, 'AR aging nets the credit → EUR outstanding 70000', String(eur?.outstanding));

      // pay the netted balance (€700) → fully settled
      const afterPay = await pay.execute(fin.id, { amountMinor: 70000 });
      ok(afterPay.balanceDueMinor === 0, 'paying the netted balance → balance 0', String(afterPay.balanceDueMinor));
      ok(afterPay.status === 'paid', 'paid once payments + credits cover the total', afterPay.status);
    });
  } finally {
    await su.query(`SELECT set_config('app.current_workspace',$1,false)`, [wsId]);
    for (const t of ['record_link', 'record', 'object_type', 'number_sequence']) await su.query(`DELETE FROM workspace.${t} WHERE workspace_id=$1`, [wsId]).catch(() => {});
    await su.query(`DELETE FROM workspace.workspaces WHERE id=$1`, [wsId]).catch(() => {});
    await su.end();
  }
  console.log(`\n${fail === 0 ? '✅' : '❌'} invoicing credit-netting DoD — ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
