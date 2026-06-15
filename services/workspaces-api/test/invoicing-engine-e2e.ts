#!/usr/bin/env tsx
// INVOICING ENGINE — P0/P1 create→finalize→get E2E (INVOICING-ENGINE-SPEC §12 P0 DoD).
//
// Drives the REAL use cases (CreateDraftInvoice / FinalizeInvoice) + repository through
// Database.runInWorkspace under the least-privilege app role (FORCE RLS active) — so it also proves
// the app role has every grant the engine needs (next_number, promote_record_field, record/object_type
// writes). Runs in a throwaway workspace, torn down (superuser) at the end.
//
//   SUPERUSER_DATABASE_URL=postgres://... pnpm exec tsx test/invoicing-engine-e2e.ts
// Exit 0 = create→finalize→get correct, totals exact, numbers gapless.

import 'dotenv/config';
import pg from 'pg';
import winston from 'winston';
import { Database } from '@nomik/platform';
import { PostgresInvoicingRepository } from '../src/modules/invoicing/infrastructure/PostgresInvoicingRepository';
import { CreateDraftInvoice } from '../src/modules/invoicing/application/CreateDraftInvoice';
import { ImportInvoice } from '../src/modules/invoicing/application/ImportInvoice';
import { FinalizeInvoice } from '../src/modules/invoicing/application/FinalizeInvoice';
import { RecordPayment } from '../src/modules/invoicing/application/RecordPayment';
import { SendInvoice } from '../src/modules/invoicing/application/SendInvoice';
import { IssueCreditNote } from '../src/modules/invoicing/application/IssueCreditNote';
import { VoidInvoice } from '../src/modules/invoicing/application/VoidInvoice';
import { CreateEstimate } from '../src/modules/invoicing/application/CreateEstimate';
import { ConvertEstimateToInvoice } from '../src/modules/invoicing/application/ConvertEstimateToInvoice';
import { PdfInvoiceRenderer } from '../src/modules/invoicing/infrastructure/PdfInvoiceRenderer';
import { PassthroughTaxProvider, LogEmailProvider } from '../src/modules/invoicing/domain/ports';
import { InvalidInvoiceTransitionError } from '../src/modules/invoicing/domain/types';

const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

let pass = 0, fail = 0;
const ok = (cond: boolean, msg: string, extra?: string) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra ? '  — ' + extra : '')); }
};
const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00.000Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
};
const seqOf = (num: string | null) => Number((num ?? '').split('-').pop());

const su = new pg.Client({ connectionString: SUPER });
const logger = winston.createLogger({ silent: true });
const db = new Database({
  host: process.env.POSTGRES_HOST || 'localhost',
  port: parseInt(process.env.POSTGRES_PORT || '15432'),
  database: process.env.POSTGRES_DB || 'agentworkspace_auth',
  username: process.env.POSTGRES_USER || 'agentworkspace_app',
  password: process.env.POSTGRES_PASSWORD || 'postgres',
  assertLeastPrivilege: true,
} as any, logger);

async function main() {
await su.connect();
await db.connect();

// throwaway workspace (superuser)
const wsId = crypto.randomUUID();
const owner = (await su.query(
  `INSERT INTO auth.users (email, display_name, password_hash)
   VALUES ('invoicing-e2e@test.local', 'Invoicing E2E', 'x')
   ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`)).rows[0];
await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsId]);
await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'invoicing-e2e', $2)`, [wsId, owner.id]);
await su.query(`SELECT set_config('app.current_workspace', '', false)`);

try {
  const repo = new PostgresInvoicingRepository(db, logger);
  const create = new CreateDraftInvoice(repo, new PassthroughTaxProvider());
  const finalize = new FinalizeInvoice(repo);
  const pay = new RecordPayment(repo);
  const today = new Date().toISOString().slice(0, 10);

  await db.runInWorkspace({ workspaceId: wsId }, async () => {
    // create a draft: 10 × €150 @ 20% + 2 × €50 @ 20%
    const { invoice: draft } = await create.execute({
      currency: 'EUR',
      customerName: 'Acme SARL',
      lines: [
        { description: 'Consulting (May)', quantity: 10, unitPriceMinor: 15000, taxRatePercent: 20 },
        { description: 'Onboarding', quantity: 2, unitPriceMinor: 5000, taxRatePercent: 20 },
      ],
    });
    ok(draft.status === 'draft', 'draft created with status=draft');
    ok(draft.number === null, 'draft has no number');
    ok(draft.lines.length === 2, 'draft has 2 line items');
    ok(draft.subtotalMinor === 160000, 'subtotal = 160000', String(draft.subtotalMinor));
    ok(draft.taxTotalMinor === 32000, 'tax total = 32000', String(draft.taxTotalMinor));
    ok(draft.totalMinor === 192000, 'total = 192000', String(draft.totalMinor));
    ok(draft.balanceDueMinor === 192000, 'balance due = 192000', String(draft.balanceDueMinor));

    // finalize → number + dates + status
    const fin = await finalize.execute(draft.id);
    ok(fin.status === 'finalized', 'finalized status');
    ok(/^INV-\d{4}-\d{4}$/.test(fin.number ?? ''), 'number formatted INV-YYYY-NNNN', fin.number ?? 'null');
    ok(fin.issueDate === today, 'issue date = today', `${fin.issueDate} vs ${today}`);
    ok(fin.dueDate === addDays(today, 30), 'due date = today + 30', fin.dueDate ?? 'null');
    ok(fin.totalMinor === 192000, 'total unchanged after finalize');

    // getInvoice round-trips
    const got = await repo.getInvoice(draft.id);
    ok(got?.number === fin.number, 'getInvoice returns the finalized number');
    ok(got?.totalMinor === 192000 && got?.lines.length === 2, 'getInvoice totals + lines correct');

    // second invoice → gapless number (seq + 1)
    const { invoice: d2 } = await create.execute({ currency: 'EUR', customerName: 'Beta Ltd', lines: [{ description: 'Audit', quantity: 1, unitPriceMinor: 99900 }] });
    const f2 = await finalize.execute(d2.id);
    ok(seqOf(f2.number) === seqOf(fin.number) + 1, 'second invoice number is gapless (+1)', `${fin.number} → ${f2.number}`);
    ok(f2.taxTotalMinor === 0 && f2.totalMinor === 99900, 'no-tax invoice totals correct');

    // re-finalizing a finalized invoice is rejected
    let rejected = false;
    try { await finalize.execute(draft.id); } catch (e) { rejected = e instanceof InvalidInvoiceTransitionError; }
    ok(rejected, 're-finalize is rejected (InvalidInvoiceTransitionError)');

    // payments: partial → paid (fin total was 192000)
    const p1 = await pay.execute(draft.id, { amountMinor: 100000 });
    ok(p1.status === 'partial' && p1.balanceDueMinor === 92000, 'partial payment → status partial, balance 92000', `${p1.status} ${p1.balanceDueMinor}`);
    const p2 = await pay.execute(draft.id, { amountMinor: 92000 });
    ok(p2.status === 'paid' && p2.balanceDueMinor === 0, 'full payment → status paid, balance 0', `${p2.status} ${p2.balanceDueMinor}`);

    // idempotent reconcile — the same key twice records ONE payment (webhook re-delivery safety)
    const { invoice: d3 } = await create.execute({ currency: 'EUR', customerName: 'Gamma', lines: [{ description: 'x', quantity: 1, unitPriceMinor: 10000 }] });
    await finalize.execute(d3.id);
    await pay.execute(d3.id, { amountMinor: 4000, idempotencyKey: 'evt_1' });
    const r2 = await pay.execute(d3.id, { amountMinor: 4000, idempotencyKey: 'evt_1' });
    ok(r2.amountPaidMinor === 4000 && r2.payments.length === 1, 'idempotent reconcile — same key records once', `paid=${r2.amountPaidMinor} payments=${r2.payments.length}`);

    // a payment on a draft is rejected
    let payRejected = false;
    const { invoice: d4 } = await create.execute({ currency: 'EUR', customerName: 'Delta', lines: [{ description: 'y', quantity: 1, unitPriceMinor: 5000 }] });
    try { await pay.execute(d4.id, { amountMinor: 1000 }); } catch (e) { payRejected = e instanceof InvalidInvoiceTransitionError; }
    ok(payRejected, 'payment on a draft is rejected');

    // send a finalized invoice → status 'sent', sent_at stamped, PDF attached (captured email provider)
    const captured: { to?: string; attachments?: number } = {};
    const send = new SendInvoice(repo, new PdfInvoiceRenderer(), new LogEmailProvider((e) => { captured.to = e.to; captured.attachments = e.attachments; }));
    const sent = await send.execute(f2.id, { to: 'ap@acme.test' });
    ok(sent.status === 'sent' && !!sent.sentAt, 'send → status sent + sent_at stamped', `${sent.status} ${sent.sentAt}`);
    ok(captured.to === 'ap@acme.test' && captured.attachments === 1, 'send emails the recipient with the PDF attached', JSON.stringify(captured));
    let sendRejected = false;
    try { await send.execute(d4.id, { to: 'x@y.com' }); } catch (e) { sendRejected = e instanceof InvalidInvoiceTransitionError; }
    ok(sendRejected, 'sending a draft is rejected');

    // regression — every invoice endpoint accepts the human-readable INV- number, not just the UUID id
    // (an agent passing the number used to trigger a uuid-cast 500 on send/get). Resolution is exact.
    ok(!!f2.number, 'finalized invoice has an INV- number', String(f2.number));
    const sentByNumber = await send.execute(f2.number as string, { to: 'ap2@acme.test' });
    ok(sentByNumber.id === f2.id && sentByNumber.status === 'sent', 'send resolves the INV- number to the invoice', `${f2.number} → ${sentByNumber.id}`);
    const fetchedByNumber = await repo.getInvoice(f2.number as string);
    ok(fetchedByNumber?.id === f2.id, 'getInvoice resolves the INV- number', String(fetchedByNumber?.number));
    const missByNumber = await repo.getInvoice('INV-9999-9999');
    ok(missByNumber === null, 'an unknown INV- number resolves to null (clean not-found, not a 500)', String(missByNumber));

    // AR aging — open balances only: f2 (Beta, 99900 unpaid, now sent) + d3 (Gamma, 10000−4000=6000 partial) = 105900,
    // both due today+30 → current. draft.id is paid, d4 is a draft → both excluded.
    const aging = await repo.getAraging(today);
    const eur = aging.find((a) => a.currency === 'EUR');
    ok(eur?.outstanding === 105900 && eur?.current === 105900 && eur?.overdue === 0 && eur?.openCount === 2,
      'AR aging — outstanding 105900, all current, 2 open', JSON.stringify(eur));

    // credit note — a full credit voids the invoice (gapless CN-… series)
    const cnUc = new IssueCreditNote(repo);
    const voidUc = new VoidInvoice(repo);
    const { invoice: d5 } = await create.execute({ currency: 'EUR', customerName: 'Epsilon', lines: [{ description: 'Service', quantity: 1, unitPriceMinor: 50000 }] });
    await finalize.execute(d5.id);
    const { creditNote, invoice: credited } = await cnUc.execute(d5.id, { amountMinor: 50000, reason: 'Project cancelled' });
    ok(/^CN-\d{4}-\d{4}$/.test(creditNote.number ?? '') && creditNote.amountMinor === 50000, 'credit note → gapless CN-YYYY-NNNN', creditNote.number ?? 'null');
    ok(credited.status === 'void', 'a full credit note voids the invoice');

    // void — a finalized invoice with no payments; voiding a PAID invoice is rejected
    const { invoice: d6 } = await create.execute({ currency: 'EUR', customerName: 'Zeta', lines: [{ description: 'X', quantity: 1, unitPriceMinor: 7000 }] });
    await finalize.execute(d6.id);
    const voided = await voidUc.execute(d6.id);
    ok(voided.status === 'void', 'void → status void');
    let voidRejected = false;
    try { await voidUc.execute(draft.id); } catch (e) { voidRejected = e instanceof InvalidInvoiceTransitionError; }
    ok(voidRejected, 'voiding a paid invoice is rejected (credit note instead)');

    // estimate / quote → convert to an invoice draft (own gapless EST- series)
    const estUc = new CreateEstimate(repo, new PassthroughTaxProvider());
    const convUc = new ConvertEstimateToInvoice(repo);
    const est = await estUc.execute({ currency: 'EUR', customerName: 'Theta', lines: [{ description: 'Quote', quantity: 4, unitPriceMinor: 25000, taxRatePercent: 20 }] });
    ok(/^EST-\d{4}-\d{4}$/.test(est.number ?? '') && est.status === 'draft', 'estimate created with gapless EST-YYYY-NNNN', est.number ?? 'null');
    ok(est.subtotalMinor === 100000 && est.taxTotalMinor === 20000 && est.totalMinor === 120000, 'estimate totals correct (100000 + 20000 tax)', `${est.subtotalMinor}/${est.taxTotalMinor}/${est.totalMinor}`);
    const { estimate: convertedEst, invoice: fromEst } = await convUc.execute(est.id);
    ok(convertedEst.status === 'converted' && convertedEst.convertedInvoiceId === fromEst.id, 'estimate marked converted + linked to the invoice');
    ok(fromEst.status === 'draft' && fromEst.subtotalMinor === 100000 && fromEst.taxTotalMinor === 20000, 'converted invoice is a draft carrying the estimate totals', `${fromEst.status}/${fromEst.subtotalMinor}`);
    const again = await convUc.execute(est.id);
    ok(again.invoice.id === fromEst.id, 'idempotent convert returns the same invoice');

    // DEDUP guard — an identical (customer+currency+lines) create returns the EXISTING invoice, not a twin
    const dedupLines = [{ description: 'Monthly retainer', quantity: 1, unitPriceMinor: 80000 }];
    const { invoice: dupA, deduped: dedA } = await create.execute({ currency: 'EUR', customerName: 'Dedup Co', lines: dedupLines });
    const { invoice: dupB, deduped: dedB } = await create.execute({ currency: 'EUR', customerName: 'Dedup Co', lines: dedupLines });
    ok(dedA === false && dedB === true && dupB.id === dupA.id, 'dedup — identical create returns the same invoice (no twin)', `${dedA}/${dedB} same=${dupA.id === dupB.id}`);
    const { invoice: twin, deduped: dedT } = await create.execute({ currency: 'EUR', customerName: 'Dedup Co', lines: dedupLines, allowDuplicate: true });
    ok(dedT === false && twin.id !== dupA.id, 'allowDuplicate forces a genuine twin');

    // IMPORT — an existing invoice keeps its OWN number + original dates + paid status, no gapless draw
    const importUc = new ImportInvoice(repo, new PassthroughTaxProvider());
    const imported = await importUc.execute({
      number: '2026-5', currency: 'EUR', customerName: 'Mako', issueDate: '2026-05-01', dueDate: '2026-05-31',
      lines: [{ description: 'Consulting 05 2026', quantity: 19, unitPriceMinor: 90000 }],
      paidAmountMinor: 1710000, paidAt: '2026-05-20', source: 'pdf',
    });
    ok(imported.number === '2026-5', 'import keeps the source number (not an INV- number)', String(imported.number));
    ok(imported.issueDate === '2026-05-01' && imported.dueDate === '2026-05-31', 'import keeps the original dates', `${imported.issueDate}/${imported.dueDate}`);
    ok(imported.status === 'paid' && imported.balanceDueMinor === 0, 'import records the paid amount → status paid', `${imported.status}/${imported.balanceDueMinor}`);
    const reimport = await importUc.execute({ number: '2026-5', currency: 'EUR', customerName: 'Mako', issueDate: '2026-05-01', lines: [{ description: 'Consulting 05 2026', quantity: 19, unitPriceMinor: 90000 }] });
    ok(reimport.id === imported.id, 'import is idempotent by number (re-import returns the existing record)');
  });
} finally {
  // teardown (superuser) — records cascade their events; drop links, types, sequence, workspace
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsId]);
  await su.query(`DELETE FROM workspace.record_link WHERE workspace_id = $1`, [wsId]);
  await su.query(`DELETE FROM workspace.record WHERE workspace_id = $1`, [wsId]);
  await su.query(`DELETE FROM workspace.object_type WHERE workspace_id = $1`, [wsId]);
  await su.query(`DELETE FROM workspace.number_sequence WHERE workspace_id = $1`, [wsId]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [wsId]);
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
  await su.end();
  await db.disconnect?.().catch?.(() => {});
}

console.log(`\n${fail === 0 ? '✅' : '❌'} invoicing engine E2E — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
