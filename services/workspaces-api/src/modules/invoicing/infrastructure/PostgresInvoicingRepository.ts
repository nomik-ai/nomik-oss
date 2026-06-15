// 🟡 INFRASTRUCTURE LAYER — INVOICING ENGINE: Postgres repository on the RECORDS plane.
//
// invoice/line_item/payment are MANAGED records — generic record writes 403 — so the engine writes them
// with its own raw SQL inside one transaction (the PostgresGoalRepository / BoardTaskProjector idiom),
// stamping workspace_id from the app.current_workspace GUC (RLS-native, unspoofable). Every write also
// lands a record_event in the SAME transaction, so invoices get the records timeline for free.
//
// Numbering is gapless because finalize calls workspace.next_number('invoice') INSIDE its transaction:
// the counter increment and the number assignment commit or roll back together.

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import { DefineObjectTypeUseCase } from '../../records/application/RecordUseCases';
import { PostgresRecordsRepository } from '../../records/infrastructure/PostgresRecordsRepository';
import type {
  InvoicingRepository, CreateDraftPersistInput, FinalizePersistInput, CreateEstimatePersistInput, ImportInvoicePersistInput,
} from '../domain/InvoicingRepository';
import {
  INVOICING_TYPES, REL, buildInvoiceDraftFields, buildLineItemFields, buildPaymentFields, buildCreditNoteFields, buildEstimateDraftFields,
} from '../domain/invoiceTypes';
import {
  type Invoice, type InvoiceLine, type InvoicePayment, type InvoiceStatus, type RecordPaymentInput,
  type IssueCreditNoteInput, type CreditNote, type Estimate, type EstimateStatus, type ComputedLine,
  InvoiceNotFoundError, InvalidInvoiceTransitionError, EstimateNotFoundError,
} from '../domain/types';
import { formatNumber } from '../domain/numbering';
import { foldAging, type AgingSummary } from '../domain/aging';
import {
  type CompanyProfile, type CompanyProfilePatch, type CompanyLogo, COMPANY_PROFILE_TEXT_KEYS,
} from '../domain/companyProfile';

/** company-profile camelCase field → snake_case column. */
const PROFILE_COL: Record<(typeof COMPANY_PROFILE_TEXT_KEYS)[number], string> = {
  legalName: 'legal_name', address: 'address', countryCode: 'country_code', vatId: 'vat_id',
  registrationNumber: 'registration_number', email: 'email', phone: 'phone', website: 'website',
  accountHolder: 'account_holder', bankName: 'bank_name', iban: 'iban', swiftBic: 'swift_bic',
  description: 'description',
};

interface ProfileDbRow {
  legal_name: string | null; address: string | null; country_code: string | null; vat_id: string | null;
  registration_number: string | null; email: string | null; phone: string | null; website: string | null;
  account_holder: string | null; bank_name: string | null; iban: string | null; swift_bic: string | null;
  description: string | null; logo: Buffer | null; logo_mime: string | null;
}

const WS = `current_setting('app.current_workspace', true)::uuid`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const INSERT_RECORD =
  `INSERT INTO workspace.record (workspace_id, object_type, fields, status, created_by_principal_id)
   VALUES (${WS}, $1, $2::jsonb, $3, $4) RETURNING id, created_at, updated_at`;
const INSERT_EVENT =
  `INSERT INTO workspace.record_event (workspace_id, record_id, kind, actor_principal_id, payload)
   VALUES (${WS}, $1, $2, $3, $4::jsonb)`;
const INSERT_LINK =
  `INSERT INTO workspace.record_link (workspace_id, relation_kind, from_record, to_record, payload)
   VALUES (${WS}, $1, $2, $3, '{}'::jsonb)
   ON CONFLICT (relation_kind, from_record, to_record) DO NOTHING`;

/** Minimal query surface satisfied by both a PoolClient (inside a txn) and Database (request/job scope).
 *  Non-generic on purpose — a generic here is more permissive than Database's `<T extends QueryResultRow>`
 *  and so Database wouldn't be assignable. `load` casts the rows to RecordDbRow. */
interface Runner { query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>; }

interface RecordDbRow { id: string; fields: Record<string, unknown>; status: string | null; created_at: string; updated_at: string; }

function num(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** issue date (ISO YYYY-MM-DD) + N days → ISO YYYY-MM-DD. Pure UTC date math. */
function addDaysISO(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function mapLine(r: RecordDbRow): InvoiceLine {
  const f = r.fields;
  return {
    id: r.id,
    description: String(f.description ?? ''),
    quantity: num(f.quantity),
    unitPriceMinor: num(f.unit_price),
    amountMinor: num(f.amount),
    taxRatePercent: num(f.tax_rate),
    taxAmountMinor: num(f.tax_amount),
    position: num(f.position),
    date: (f.date as string) ?? undefined,
  };
}

function mapPayment(r: RecordDbRow): InvoicePayment {
  const f = r.fields;
  return {
    id: r.id,
    amountMinor: num(f.amount),
    paidAt: (f.paid_at as string) ?? null,
    method: (f.method as string) ?? null,
    reference: (f.reference as string) ?? null,
    status: (f.status as string) ?? null,
  };
}

function assemble(inv: RecordDbRow, lines: InvoiceLine[], payments: InvoicePayment[], creditedMinor = 0): Invoice {
  const f = inv.fields;
  const discountMinor = num(f.discount);
  const subtotalMinor = lines.reduce((s, l) => s + l.amountMinor, 0);
  const taxTotalMinor = lines.reduce((s, l) => s + l.taxAmountMinor, 0);
  const totalMinor = subtotalMinor + taxTotalMinor - discountMinor;
  // only CLEARED payments reduce the balance (pending/failed don't) — the engine's authoritative paid sum.
  const amountPaidMinor = payments
    .filter((p) => p.status !== 'pending' && p.status !== 'failed')
    .reduce((s, p) => s + p.amountMinor, 0);
  return {
    id: inv.id,
    number: (f.invoice_number as string) ?? null,
    status: (inv.status as InvoiceStatus) ?? 'draft',
    currency: String(f.currency ?? ''),
    customerName: String(f.customer_name ?? ''),
    customerAddress: (f.customer_address as string) ?? null,
    customerId: null,
    issueDate: (f.issue_date as string) ?? null,
    dueDate: (f.due_date as string) ?? null,
    sentAt: (f.sent_at as string) ?? null,
    terms: (f.terms as string) ?? null,
    notes: (f.notes as string) ?? null,
    discountMinor,
    subtotalMinor,
    taxTotalMinor,
    totalMinor,
    amountPaidMinor,
    creditedMinor,
    // a partial credit note reduces what's owed, alongside payments (a FULL credit voids the invoice).
    balanceDueMinor: totalMinor - amountPaidMinor - creditedMinor,
    lines,
    payments,
    createdAt: inv.created_at,
    updatedAt: inv.updated_at,
  };
}

function assembleEstimate(est: RecordDbRow, lines: InvoiceLine[], customerId: string | null): Estimate {
  const f = est.fields;
  const discountMinor = num(f.discount);
  const subtotalMinor = lines.reduce((s, l) => s + l.amountMinor, 0);
  const taxTotalMinor = lines.reduce((s, l) => s + l.taxAmountMinor, 0);
  return {
    id: est.id,
    number: (f.estimate_number as string) ?? null,
    status: (est.status as EstimateStatus) ?? 'draft',
    currency: String(f.currency ?? ''),
    customerName: String(f.customer_name ?? ''),
    customerId,
    issueDate: (f.issue_date as string) ?? null,
    validUntil: (f.valid_until as string) ?? null,
    discountMinor,
    subtotalMinor,
    taxTotalMinor,
    totalMinor: subtotalMinor + taxTotalMinor - discountMinor,
    convertedInvoiceId: (f.converted_invoice_id as string) ?? null,
    lines,
    createdAt: est.created_at,
    updatedAt: est.updated_at,
  };
}

export class PostgresInvoicingRepository implements InvoicingRepository {
  private readonly defineType: DefineObjectTypeUseCase;

  constructor(private readonly db: Database, private readonly logger: Logger, defineType?: DefineObjectTypeUseCase) {
    this.defineType = defineType ?? new DefineObjectTypeUseCase(new PostgresRecordsRepository(db, logger), logger);
  }

  /** Version-aware provision (the BoardTaskProjector idiom): re-define a type whose stored def is missing
   *  the current sentinel field (add-only evolution). Idempotent — a current def is skipped. */
  async ensureTypes(): Promise<void> {
    for (const t of INVOICING_TYPES) {
      const r = await this.db.query<{ fields: Array<{ key?: string }> | null }>(
        `SELECT fields FROM workspace.object_type WHERE key = $1 AND workspace_id = ${WS}`,
        [t.key],
      );
      const stored = r.rows[0]?.fields;
      if (Array.isArray(stored) && stored.some((f) => f?.key === t.sentinel)) continue;
      await this.defineType.execute({ key: t.key, label: t.label, fields: [...t.fields], system: true, managed: true });
    }
  }

  async createDraft(input: CreateDraftPersistInput): Promise<Invoice> {
    await this.ensureTypes();
    const principalId = input.principalId ?? null;
    const invFields = buildInvoiceDraftFields(input); // built once — also the assemble source (RETURNING omits fields)
    // Stamp the content signature so a later create can find this invoice by substance (the dedup guard).
    if (input.contentSig) (invFields as Record<string, unknown>).external_refs = { dedup_sig: input.contentSig };
    return this.db.transaction(async (client) => {
      const invRes = await client.query<{ id: string; created_at: string; updated_at: string }>(
        INSERT_RECORD, ['invoice', JSON.stringify(invFields), 'draft', principalId]);
      const inv = invRes.rows[0];
      await client.query(INSERT_EVENT, [inv.id, 'created', principalId, '{}']);

      const lines: InvoiceLine[] = [];
      for (const cl of input.lines) {
        const liRes = await client.query<{ id: string }>(
          INSERT_RECORD, ['line_item', JSON.stringify(buildLineItemFields(cl)), null, principalId]);
        const li = liRes.rows[0];
        await client.query(INSERT_LINK, [REL.invoiceLineItem, inv.id, li.id]);
        lines.push({ ...cl, id: li.id });
      }
      if (input.customerId) {
        await client.query(INSERT_LINK, [REL.invoiceCustomer, inv.id, input.customerId]);
      }

      const built = assemble(
        { id: inv.id, fields: invFields, status: 'draft', created_at: inv.created_at, updated_at: inv.updated_at },
        lines, [],
      );
      built.customerId = input.customerId ?? null;
      return built;
    });
  }

  /** The dedup guard's read side — the most recent NON-VOID invoice carrying this content signature, or
   *  null. A void invoice never blocks a re-issue (you intentionally killed it). */
  async findByContentSignature(contentSig: string): Promise<Invoice | null> {
    const r = await this.db.query<{ id: string }>(
      `SELECT id FROM workspace.record
       WHERE object_type = 'invoice' AND workspace_id = ${WS}
         AND fields->'external_refs'->>'dedup_sig' = $1
         AND COALESCE(status, 'draft') <> 'void'
       ORDER BY created_at DESC LIMIT 1`,
      [contentSig],
    );
    return r.rows[0] ? this.load(this.db, r.rows[0].id) : null;
  }

  /** Import an EXISTING invoice faithfully: its own number + original issue/due dates + already-paid
   *  status are preserved, and it does NOT draw the gapless INV- sequence (an imported historical document
   *  keeps its real identity). Idempotent by `number` — re-importing returns the existing record. The paid
   *  amount (if any) lands as a cleared payment so the imported balance is correct. */
  async importInvoice(input: ImportInvoicePersistInput): Promise<Invoice> {
    await this.ensureTypes();
    const principalId = input.principalId ?? null;
    const existingId = await this.resolveRecordId(this.db, input.number, 'invoice', 'invoice_number');
    if (existingId) { const found = await this.load(this.db, existingId); if (found) return found; }

    const subtotal = input.lines.reduce((s, l) => s + l.amountMinor, 0);
    const taxTotal = input.lines.reduce((s, l) => s + l.taxAmountMinor, 0);
    const discount = input.discountMinor ?? 0;
    const total = subtotal + taxTotal - discount;
    const paid = input.paidAmountMinor && input.paidAmountMinor > 0 ? input.paidAmountMinor : 0;
    const status: InvoiceStatus = total > 0 && paid >= total ? 'paid' : paid > 0 ? 'partial' : 'finalized';

    const invFields: Record<string, unknown> = {
      title: `${input.number} · ${input.customerName}`,
      invoice_number: input.number,
      status,
      issue_date: input.issueDate,
      due_date: input.dueDate,
      currency: input.currency,
      customer_name: input.customerName,
      due_in_days: 30, // informational only — due_date is explicit on an import
      external_refs: {
        import: { source: input.source ?? 'import', original_number: input.number },
        ...(input.contentSig ? { dedup_sig: input.contentSig } : {}),
      },
    };
    if (discount > 0) invFields.discount = discount;
    if (input.customerAddress != null) invFields.customer_address = input.customerAddress;
    if (input.terms != null) invFields.terms = input.terms;
    if (input.notes != null) invFields.notes = input.notes;
    if (input.taxMode != null) invFields.tax_mode = input.taxMode;

    return this.db.transaction(async (client) => {
      const invRes = await client.query<{ id: string; created_at: string; updated_at: string }>(
        INSERT_RECORD, ['invoice', JSON.stringify(invFields), status, principalId]);
      const inv = invRes.rows[0];
      await client.query(INSERT_EVENT, [inv.id, 'created', principalId,
        JSON.stringify({ imported: true, source: input.source ?? 'import', number: input.number })]);

      const lines: InvoiceLine[] = [];
      for (const cl of input.lines) {
        const liRes = await client.query<{ id: string }>(
          INSERT_RECORD, ['line_item', JSON.stringify(buildLineItemFields(cl)), null, principalId]);
        await client.query(INSERT_LINK, [REL.invoiceLineItem, inv.id, liRes.rows[0].id]);
        lines.push({ ...cl, id: liRes.rows[0].id });
      }
      if (input.customerId) await client.query(INSERT_LINK, [REL.invoiceCustomer, inv.id, input.customerId]);

      const payments: InvoicePayment[] = [];
      if (paid > 0) {
        const paidAt = input.paidAt ?? input.issueDate;
        const payFields = buildPaymentFields({ amountMinor: paid, status: 'cleared', paidAt, method: 'other' });
        const payRes = await client.query<{ id: string }>(
          INSERT_RECORD, ['payment', JSON.stringify(payFields), 'cleared', principalId]);
        await client.query(INSERT_LINK, [REL.invoicePayment, inv.id, payRes.rows[0].id]);
        await client.query(INSERT_EVENT, [payRes.rows[0].id, 'created', principalId, '{}']);
        payments.push({ id: payRes.rows[0].id, amountMinor: paid, paidAt, method: 'other', reference: null, status: 'cleared' });
      }

      const built = assemble(
        { id: inv.id, fields: invFields, status, created_at: inv.created_at, updated_at: inv.updated_at },
        lines, payments,
      );
      built.customerId = input.customerId ?? null;
      return built;
    });
  }

  async finalize(idOrNumber: string, input: FinalizePersistInput): Promise<Invoice> {
    const principalId = input.principalId ?? null;
    return this.db.transaction(async (client) => {
      const invoiceId = await this.resolveRecordId(client, idOrNumber, 'invoice', 'invoice_number');
      if (!invoiceId) throw new InvoiceNotFoundError(idOrNumber);
      const cur = await client.query<RecordDbRow>(
        `SELECT id, fields, status, created_at, updated_at FROM workspace.record
         WHERE id = $1 AND object_type = 'invoice' AND workspace_id = ${WS}`,
        [invoiceId],
      );
      if (cur.rowCount === 0) throw new InvoiceNotFoundError(invoiceId);
      const row = cur.rows[0];
      if (row.status !== 'draft') throw new InvalidInvoiceTransitionError(invoiceId, (row.status as InvoiceStatus) ?? 'draft', 'finalize');

      const dueInDays = num(row.fields.due_in_days, 30);
      const dueDate = addDaysISO(input.issueDate, dueInDays);
      // Gapless: next_number runs in THIS transaction — a rollback returns the number.
      const seqRes = await client.query<{ seq: string }>(`SELECT workspace.next_number('invoice') AS seq`);
      const seq = num(seqRes.rows[0].seq);
      const number = formatNumber(seq, { prefix: 'INV', year: num(input.issueDate.slice(0, 4)) });

      const patch = {
        invoice_number: number,
        status: 'finalized',
        issue_date: input.issueDate,
        due_date: dueDate,
        title: `${number} · ${String(row.fields.customer_name ?? '')}`,
      };
      await client.query(
        `UPDATE workspace.record SET status = 'finalized', fields = fields || $2::jsonb, updated_at = now()
         WHERE id = $1 AND object_type = 'invoice' AND workspace_id = ${WS}`,
        [invoiceId, JSON.stringify(patch)],
      );
      await client.query(INSERT_EVENT, [invoiceId, 'status', principalId,
        JSON.stringify({ changed: ['status', 'invoice_number'], status: 'finalized', invoice_number: number })]);

      const reread = await this.load(client, invoiceId);
      if (!reread) throw new InvoiceNotFoundError(invoiceId);
      return reread;
    });
  }

  async recordPayment(idOrNumber: string, input: RecordPaymentInput): Promise<Invoice> {
    const principalId = input.principalId ?? null;
    return this.db.transaction(async (client) => {
      const invoiceId = await this.resolveRecordId(client, idOrNumber, 'invoice', 'invoice_number');
      if (!invoiceId) throw new InvoiceNotFoundError(idOrNumber);
      const cur = await client.query<{ status: string | null }>(
        `SELECT status FROM workspace.record WHERE id = $1 AND object_type = 'invoice' AND workspace_id = ${WS}`,
        [invoiceId],
      );
      if (cur.rowCount === 0) throw new InvoiceNotFoundError(invoiceId);
      const status = (cur.rows[0].status as InvoiceStatus) ?? 'draft';
      if (status === 'draft' || status === 'void') throw new InvalidInvoiceTransitionError(invoiceId, status, 'record a payment on');

      // Idempotency (webhook re-delivery): a payment already linked under the same key is a no-op.
      if (input.idempotencyKey) {
        const dup = await client.query(
          `SELECT r.id FROM workspace.record r
           JOIN workspace.record_link l ON l.to_record = r.id
           WHERE l.relation_kind = $2 AND l.from_record = $1
             AND r.object_type = 'payment' AND r.workspace_id = ${WS}
             AND r.fields->'external_ref'->>'key' = $3 LIMIT 1`,
          [invoiceId, REL.invoicePayment, input.idempotencyKey],
        );
        if ((dup.rowCount ?? 0) > 0) { const existing = await this.load(client, invoiceId); if (existing) return existing; }
      }

      const payRes = await client.query<{ id: string }>(
        INSERT_RECORD, ['payment', JSON.stringify(buildPaymentFields(input)), input.status ?? 'cleared', principalId]);
      const payId = payRes.rows[0].id;
      await client.query(INSERT_LINK, [REL.invoicePayment, invoiceId, payId]);
      await client.query(INSERT_EVENT, [payId, 'created', principalId, '{}']);

      // recompute paid/partial from the NETTED balance (cleared payments + issued credits both reduce it).
      const agg = await this.load(client, invoiceId);
      if (!agg) throw new InvoiceNotFoundError(invoiceId);
      let next: InvoiceStatus = status;
      if (agg.totalMinor > 0 && agg.balanceDueMinor <= 0) next = 'paid';
      else if (agg.amountPaidMinor > 0) next = 'partial';
      if (next !== status) {
        // Mirror the new status into fields.status too — the generic records grid projects fields.status
        // (the promoted column), so the column-only write left it showing the STALE prior status.
        await client.query(
          `UPDATE workspace.record SET status = $2, fields = fields || jsonb_build_object('status', $2::text), updated_at = now() WHERE id = $1 AND object_type = 'invoice' AND workspace_id = ${WS}`,
          [invoiceId, next]);
        await client.query(INSERT_EVENT, [invoiceId, 'status', principalId, JSON.stringify({ changed: ['status'], status: next })]);
        agg.status = next;
      }
      return agg;
    });
  }

  async markSent(idOrNumber: string, input: { sentAt: string; principalId?: string | null }): Promise<Invoice> {
    const principalId = input.principalId ?? null;
    return this.db.transaction(async (client) => {
      const invoiceId = await this.resolveRecordId(client, idOrNumber, 'invoice', 'invoice_number');
      if (!invoiceId) throw new InvoiceNotFoundError(idOrNumber);
      const cur = await client.query<{ status: string | null }>(
        `SELECT status FROM workspace.record WHERE id = $1 AND object_type = 'invoice' AND workspace_id = ${WS}`,
        [invoiceId],
      );
      if (cur.rowCount === 0) throw new InvoiceNotFoundError(invoiceId);
      const status = (cur.rows[0].status as InvoiceStatus) ?? 'draft';
      if (status === 'draft' || status === 'void') throw new InvalidInvoiceTransitionError(invoiceId, status, 'send');
      const next: InvoiceStatus = status === 'finalized' ? 'sent' : status; // a re-send keeps partial/paid/sent
      await client.query(
        `UPDATE workspace.record SET status = $2, fields = fields || $3::jsonb, updated_at = now()
         WHERE id = $1 AND object_type = 'invoice' AND workspace_id = ${WS}`,
        // status mirrored into fields.status too (the records grid projects fields.status, not the column).
        [invoiceId, next, JSON.stringify({ sent_at: input.sentAt, status: next })],
      );
      await client.query(INSERT_EVENT, [invoiceId, 'status', principalId,
        JSON.stringify({ changed: next !== status ? ['status', 'sent_at'] : ['sent_at'], status: next, sent_at: input.sentAt })]);
      const agg = await this.load(client, invoiceId);
      if (!agg) throw new InvoiceNotFoundError(invoiceId);
      return agg;
    });
  }

  async issueCreditNote(idOrNumber: string, input: IssueCreditNoteInput): Promise<{ creditNote: CreditNote; invoice: Invoice }> {
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new Error('invalid credit note — amountMinor must be a positive integer (minor units)');
    }
    const principalId = input.principalId ?? null;
    const issueDate = new Date().toISOString().slice(0, 10);
    return this.db.transaction(async (client) => {
      const invoiceId = await this.resolveRecordId(client, idOrNumber, 'invoice', 'invoice_number');
      if (!invoiceId) throw new InvoiceNotFoundError(idOrNumber);
      const inv = await this.load(client, invoiceId);
      if (!inv) throw new InvoiceNotFoundError(invoiceId);
      if (inv.status === 'draft' || inv.status === 'void') throw new InvalidInvoiceTransitionError(invoiceId, inv.status, 'issue a credit note against');
      if (input.amountMinor > inv.totalMinor) throw new Error('invalid credit note — amount exceeds the invoice total');

      const seqRes = await client.query<{ seq: string }>(`SELECT workspace.next_number('credit_note') AS seq`);
      const number = formatNumber(num(seqRes.rows[0].seq), { prefix: 'CN', year: num(issueDate.slice(0, 4)) });
      const fields = buildCreditNoteFields({ number, currency: inv.currency, customerName: inv.customerName, amountMinor: input.amountMinor, issueDate, reason: input.reason });
      const cnRes = await client.query<{ id: string; created_at: string }>(
        `INSERT INTO workspace.record (workspace_id, object_type, fields, status, created_by_principal_id)
         VALUES (${WS}, 'credit_note', $1::jsonb, 'issued', $2) RETURNING id, created_at`,
        [JSON.stringify(fields), principalId]);
      const cnId = cnRes.rows[0].id;
      await client.query(INSERT_LINK, [REL.creditNoteInvoice, cnId, invoiceId]);
      await client.query(INSERT_EVENT, [cnId, 'created', principalId, '{}']);

      // A full credit voids the invoice (gapless-correct reversal). A partial credit leaves it open.
      if (input.amountMinor >= inv.totalMinor) {
        await client.query(
          `UPDATE workspace.record SET status = 'void', fields = fields || '{"status":"void"}'::jsonb, updated_at = now() WHERE id = $1 AND object_type = 'invoice' AND workspace_id = ${WS}`,
          [invoiceId]);
        await client.query(INSERT_EVENT, [invoiceId, 'status', principalId, JSON.stringify({ changed: ['status'], status: 'void', credit_note: number })]);
      }

      const invoice = await this.load(client, invoiceId);
      if (!invoice) throw new InvoiceNotFoundError(invoiceId);
      const creditNote: CreditNote = {
        id: cnId, number, status: 'issued', currency: inv.currency, customerName: inv.customerName,
        amountMinor: input.amountMinor, reason: input.reason ?? null, invoiceId, issueDate, createdAt: cnRes.rows[0].created_at,
      };
      return { creditNote, invoice };
    });
  }

  async voidInvoice(idOrNumber: string, input: { principalId?: string | null }): Promise<Invoice> {
    const principalId = input.principalId ?? null;
    return this.db.transaction(async (client) => {
      const invoiceId = await this.resolveRecordId(client, idOrNumber, 'invoice', 'invoice_number');
      if (!invoiceId) throw new InvoiceNotFoundError(idOrNumber);
      const inv = await this.load(client, invoiceId);
      if (!inv) throw new InvoiceNotFoundError(invoiceId);
      if (inv.status === 'void') throw new InvalidInvoiceTransitionError(invoiceId, inv.status, 'void');
      if (inv.amountPaidMinor > 0) throw new InvalidInvoiceTransitionError(invoiceId, inv.status, 'void (it has payments — issue a credit note instead)');
      await client.query(
        // status mirrored into fields.status too (the records grid projects fields.status, not the column).
        `UPDATE workspace.record SET status = 'void', fields = fields || '{"status":"void"}'::jsonb, updated_at = now() WHERE id = $1 AND object_type = 'invoice' AND workspace_id = ${WS}`,
        [invoiceId]);
      await client.query(INSERT_EVENT, [invoiceId, 'status', principalId, JSON.stringify({ changed: ['status'], status: 'void' })]);
      const out = await this.load(client, invoiceId);
      if (!out) throw new InvoiceNotFoundError(invoiceId);
      return out;
    });
  }

  async getInvoice(idOrNumber: string): Promise<Invoice | null> {
    const id = await this.resolveRecordId(this.db, idOrNumber, 'invoice', 'invoice_number');
    return id ? this.load(this.db, id) : null;
  }

  async getAraging(asOf: string): Promise<AgingSummary[]> {
    // One query: per OPEN invoice, total (Σ line amount + Σ line tax − discount) and cleared paid.
    const rows = await this.db.query<{ currency: string | null; due_date: string | null; total: string; paid: string; credited: string }>(
      `SELECT inv.fields->>'currency' AS currency,
              inv.fields->>'due_date'  AS due_date,
              ( COALESCE((SELECT SUM((li.fields->>'amount')::numeric) FROM workspace.record li
                          JOIN workspace.record_link ll ON ll.to_record = li.id
                          WHERE ll.from_record = inv.id AND ll.relation_kind = $1
                            AND li.object_type = 'line_item' AND li.workspace_id = ${WS}), 0)
              + COALESCE((SELECT SUM((li.fields->>'tax_amount')::numeric) FROM workspace.record li
                          JOIN workspace.record_link ll ON ll.to_record = li.id
                          WHERE ll.from_record = inv.id AND ll.relation_kind = $1
                            AND li.object_type = 'line_item' AND li.workspace_id = ${WS}), 0)
              - COALESCE((inv.fields->>'discount')::numeric, 0) ) AS total,
              COALESCE((SELECT SUM((p.fields->>'amount')::numeric) FROM workspace.record p
                        JOIN workspace.record_link lp ON lp.to_record = p.id
                        WHERE lp.from_record = inv.id AND lp.relation_kind = $2
                          AND p.object_type = 'payment' AND p.workspace_id = ${WS}
                          AND COALESCE(p.status, 'cleared') NOT IN ('pending', 'failed')), 0) AS paid,
              COALESCE((SELECT SUM((cn.fields->>'amount')::numeric) FROM workspace.record cn
                        JOIN workspace.record_link lc ON lc.from_record = cn.id
                        WHERE lc.to_record = inv.id AND lc.relation_kind = $3
                          AND cn.object_type = 'credit_note' AND cn.workspace_id = ${WS}
                          AND COALESCE(cn.status, 'issued') = 'issued'), 0) AS credited
       FROM workspace.record inv
       WHERE inv.object_type = 'invoice' AND inv.workspace_id = ${WS}
         AND COALESCE(inv.status, 'draft') NOT IN ('draft', 'paid', 'void')`,
      [REL.invoiceLineItem, REL.invoicePayment, REL.creditNoteInvoice],
    );
    const acc = new Map<string, AgingSummary>();
    for (const r of rows.rows) {
      const balance = Math.round(num(r.total) - num(r.paid) - num(r.credited));
      foldAging(acc, r.currency ?? 'EUR', balance, r.due_date, asOf);
    }
    return [...acc.values()].sort((a, b) => b.outstanding - a.outstanding);
  }

  async createEstimate(input: CreateEstimatePersistInput): Promise<Estimate> {
    await this.ensureTypes();
    const principalId = input.principalId ?? null;
    const issueDate = new Date().toISOString().slice(0, 10);
    return this.db.transaction(async (client) => {
      const seqRes = await client.query<{ seq: string }>(`SELECT workspace.next_number('estimate') AS seq`);
      const number = formatNumber(num(seqRes.rows[0].seq), { prefix: 'EST', year: num(issueDate.slice(0, 4)) });
      const estFields = buildEstimateDraftFields(input, number, issueDate);
      const estRes = await client.query<{ id: string; created_at: string; updated_at: string }>(
        INSERT_RECORD, ['estimate', JSON.stringify(estFields), 'draft', principalId]);
      const est = estRes.rows[0];
      await client.query(INSERT_EVENT, [est.id, 'created', principalId, '{}']);
      const lines: InvoiceLine[] = [];
      for (const cl of input.lines) {
        const liRes = await client.query<{ id: string }>(INSERT_RECORD, ['line_item', JSON.stringify(buildLineItemFields(cl)), null, principalId]);
        await client.query(INSERT_LINK, [REL.estimateLineItem, est.id, liRes.rows[0].id]);
        lines.push({ ...cl, id: liRes.rows[0].id });
      }
      if (input.customerId) await client.query(INSERT_LINK, [REL.estimateCustomer, est.id, input.customerId]);
      return assembleEstimate({ id: est.id, fields: estFields, status: 'draft', created_at: est.created_at, updated_at: est.updated_at }, lines, input.customerId ?? null);
    });
  }

  async getEstimate(idOrNumber: string): Promise<Estimate | null> {
    const id = await this.resolveRecordId(this.db, idOrNumber, 'estimate', 'estimate_number');
    return id ? this.loadEstimate(this.db, id) : null;
  }

  async convertEstimate(idOrNumber: string, input: { principalId?: string | null }): Promise<{ estimate: Estimate; invoice: Invoice }> {
    const principalId = input.principalId ?? null;
    const estimateId = await this.resolveRecordId(this.db, idOrNumber, 'estimate', 'estimate_number');
    if (!estimateId) throw new EstimateNotFoundError(idOrNumber);
    const est = await this.loadEstimate(this.db, estimateId);
    if (!est) throw new EstimateNotFoundError(estimateId);
    // Idempotent: a re-convert returns the already-created invoice.
    if (est.convertedInvoiceId) {
      const existing = await this.getInvoice(est.convertedInvoiceId);
      if (existing) return { estimate: est, invoice: existing };
    }
    const lines: ComputedLine[] = est.lines.map((l) => ({
      description: l.description, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor,
      amountMinor: l.amountMinor, taxRatePercent: l.taxRatePercent, taxAmountMinor: l.taxAmountMinor, position: l.position, date: l.date,
    }));
    const invoice = await this.createDraft({
      currency: est.currency, customerName: est.customerName, customerId: est.customerId,
      discountMinor: est.discountMinor > 0 ? est.discountMinor : undefined, dueInDays: 30, lines, principalId,
    });
    await this.db.transaction(async (client) => {
      await client.query(
        `UPDATE workspace.record SET status = 'converted', fields = fields || $2::jsonb, updated_at = now()
         WHERE id = $1 AND object_type = 'estimate' AND workspace_id = ${WS}`,
        [estimateId, JSON.stringify({ status: 'converted', converted_invoice_id: invoice.id })]);
      await client.query(INSERT_LINK, [REL.estimateInvoice, estimateId, invoice.id]);
      await client.query(INSERT_EVENT, [estimateId, 'status', principalId, JSON.stringify({ changed: ['status'], status: 'converted', converted_invoice_id: invoice.id })]);
    });
    const updated = await this.loadEstimate(this.db, estimateId);
    return { estimate: updated ?? est, invoice };
  }

  private async loadEstimate(run: Runner, estimateId: string): Promise<Estimate | null> {
    const estRes = await run.query(
      `SELECT id, fields, status, created_at, updated_at FROM workspace.record
       WHERE id = $1 AND object_type = 'estimate' AND workspace_id = ${WS}`,
      [estimateId]);
    if (estRes.rowCount === 0) return null;
    const lines = await run.query(
      `SELECT r.id, r.fields, r.status, r.created_at, r.updated_at FROM workspace.record r
       JOIN workspace.record_link l ON l.to_record = r.id
       WHERE l.relation_kind = $2 AND l.from_record = $1 AND r.object_type = 'line_item' AND r.workspace_id = ${WS}
       ORDER BY (r.fields->>'position')::numeric NULLS LAST, r.created_at`,
      [estimateId, REL.estimateLineItem]);
    const cust = await run.query(
      `SELECT to_record FROM workspace.record_link WHERE relation_kind = $2 AND from_record = $1 AND workspace_id = ${WS} LIMIT 1`,
      [estimateId, REL.estimateCustomer]);
    return assembleEstimate(estRes.rows[0] as RecordDbRow, (lines.rows as RecordDbRow[]).map(mapLine), (cust.rows[0]?.to_record as string) ?? null);
  }

  /** Resolve a caller-supplied identifier to the canonical record UUID. Agents and the UI hold whichever
   *  identifier they last saw — the `id` UUID OR the human-readable number (INV-…/EST-…). A UUID returns
   *  as-is (no DB hit); anything else is looked up by its `numberField` within the RLS-bound workspace.
   *  Returns null when nothing matches, so callers raise a clean NotFound instead of a uuid-cast 500. */
  private async resolveRecordId(run: Runner, idOrNumber: string, objectType: string, numberField: string): Promise<string | null> {
    if (UUID_RE.test(idOrNumber)) return idOrNumber;
    const r = await run.query(
      `SELECT id FROM workspace.record
       WHERE object_type = $2 AND fields->>$3 = $1 AND workspace_id = ${WS} LIMIT 1`,
      [idOrNumber, objectType, numberField],
    );
    return (r.rows[0]?.id as string) ?? null;
  }

  /** Load the aggregate via a runner (a txn client, or Database in request/job scope). */
  private async load(run: Runner, invoiceId: string): Promise<Invoice | null> {
    const invRes = await run.query(
      `SELECT id, fields, status, created_at, updated_at FROM workspace.record
       WHERE id = $1 AND object_type = 'invoice' AND workspace_id = ${WS}`,
      [invoiceId],
    );
    if (invRes.rowCount === 0) return null;
    const lines = await run.query(
      `SELECT r.id, r.fields, r.status, r.created_at, r.updated_at
       FROM workspace.record r
       JOIN workspace.record_link l ON l.to_record = r.id
       WHERE l.relation_kind = $2 AND l.from_record = $1
         AND r.object_type = 'line_item' AND r.workspace_id = ${WS}
       ORDER BY (r.fields->>'position')::numeric NULLS LAST, r.created_at`,
      [invoiceId, REL.invoiceLineItem],
    );
    const payments = await run.query(
      `SELECT r.id, r.fields, r.status, r.created_at, r.updated_at
       FROM workspace.record r
       JOIN workspace.record_link l ON l.to_record = r.id
       WHERE l.relation_kind = $2 AND l.from_record = $1
         AND r.object_type = 'payment' AND r.workspace_id = ${WS}
       ORDER BY r.created_at`,
      [invoiceId, REL.invoicePayment],
    );
    const cust = await run.query(
      `SELECT to_record FROM workspace.record_link
       WHERE relation_kind = $2 AND from_record = $1 AND workspace_id = ${WS} LIMIT 1`,
      [invoiceId, REL.invoiceCustomer],
    );
    // Issued credit notes against this invoice reduce what's owed (the credit_note is the FROM, the
    // invoice the TO — REL.creditNoteInvoice). A full credit already voids the invoice; a partial credit
    // nets here so balance_due reflects the real receivable.
    const credits = await run.query(
      `SELECT COALESCE(SUM((r.fields->>'amount')::numeric), 0) AS credited
       FROM workspace.record r
       JOIN workspace.record_link l ON l.from_record = r.id
       WHERE l.relation_kind = $2 AND l.to_record = $1
         AND r.object_type = 'credit_note' AND r.workspace_id = ${WS}
         AND COALESCE(r.status, 'issued') = 'issued'`,
      [invoiceId, REL.creditNoteInvoice],
    );
    const built = assemble(
      invRes.rows[0] as RecordDbRow,
      (lines.rows as RecordDbRow[]).map(mapLine),
      (payments.rows as RecordDbRow[]).map(mapPayment),
      num(credits.rows[0]?.credited),
    );
    built.customerId = (cust.rows[0]?.to_record as string) ?? null;
    return built;
  }

  // ── company profile (seller identity + branding) ──────────────────────────────────────────────────
  async getCompanyProfile(): Promise<CompanyProfile | null> {
    const r = await this.db.query<ProfileDbRow>(
      `SELECT legal_name, address, country_code, vat_id, registration_number, email, phone, website,
              account_holder, bank_name, iban, swift_bic, description, logo, logo_mime
       FROM workspace.invoice_company_profile WHERE workspace_id = ${WS}`,
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      legalName: row.legal_name, address: row.address, countryCode: row.country_code, vatId: row.vat_id,
      registrationNumber: row.registration_number, email: row.email, phone: row.phone, website: row.website,
      accountHolder: row.account_holder, bankName: row.bank_name, iban: row.iban, swiftBic: row.swift_bic,
      description: row.description,
      logo: row.logo && row.logo_mime ? { bytes: Uint8Array.from(row.logo), mime: row.logo_mime } : null,
    };
  }

  /** Upsert the editable text fields (PATCH: only keys present in `patch` are written; `null` clears). */
  async upsertCompanyProfile(patch: CompanyProfilePatch): Promise<CompanyProfile> {
    const cols: string[] = [];
    const vals: unknown[] = [];
    for (const key of COMPANY_PROFILE_TEXT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        cols.push(PROFILE_COL[key]);
        const v = patch[key];
        vals.push(typeof v === 'string' ? (v.trim() === '' ? null : v.trim()) : (v ?? null));
      }
    }
    const insertCols = ['workspace_id', ...cols];
    const insertVals = [`${WS}`, ...vals.map((_, i) => `$${i + 1}`)];
    const updates = [...cols.map((c, i) => `${c} = $${i + 1}`), 'updated_at = now()'];
    await this.db.query(
      `INSERT INTO workspace.invoice_company_profile (${insertCols.join(', ')})
       VALUES (${insertVals.join(', ')})
       ON CONFLICT (workspace_id) DO UPDATE SET ${updates.join(', ')}`,
      vals,
    );
    const profile = await this.getCompanyProfile();
    if (!profile) throw new Error('company profile upsert did not persist');
    return profile;
  }

  /** Store/replace the logo bytes (`null` clears it), upserting the row if it doesn't exist yet. */
  async setCompanyLogo(logo: CompanyLogo | null): Promise<void> {
    const bytes = logo ? Buffer.from(logo.bytes) : null;
    const mime = logo ? logo.mime : null;
    await this.db.query(
      `INSERT INTO workspace.invoice_company_profile (workspace_id, logo, logo_mime)
       VALUES (${WS}, $1, $2)
       ON CONFLICT (workspace_id) DO UPDATE SET logo = $1, logo_mime = $2, updated_at = now()`,
      [bytes, mime],
    );
  }
}
