// 🔴 PRESENTATION LAYER — INVOICING ENGINE HTTP surface (INVOICING-ENGINE-SPEC P1).
//
// Every route already ran requireRole('member') + workspaceContext, so RLS is bound. The controller
// validates input, stamps the principal as author (NEVER client-set), calls the use cases, and maps
// domain errors to problem+json. Invoices are MANAGED records — this engine is the only write door,
// so the generic records API can't mutate them; these endpoints are that door.

import { Response } from 'express';
import { ApiResponse, type AuthzRequest } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';
import type { Logger } from 'winston';
import type { CreateDraftInvoice } from '../application/CreateDraftInvoice';
import type { FinalizeInvoice } from '../application/FinalizeInvoice';
import type { RecordPayment } from '../application/RecordPayment';
import type { SendInvoice } from '../application/SendInvoice';
import type { IssueCreditNote } from '../application/IssueCreditNote';
import type { VoidInvoice } from '../application/VoidInvoice';
import type { CreateEstimate } from '../application/CreateEstimate';
import type { ConvertEstimateToInvoice } from '../application/ConvertEstimateToInvoice';
import type { ImportInvoice } from '../application/ImportInvoice';
import type { InvoicingRepository } from '../domain/InvoicingRepository';
import type { PdfRenderer } from '../domain/ports';
import type { FacturXRenderer } from '../infrastructure/FacturXRenderer';
import { InvoiceNotFoundError, InvalidInvoiceTransitionError, EstimateNotFoundError, type CreateDraftInput, type DraftLineInput, type ImportInvoiceInput } from '../domain/types';
import { type CompanyProfile, type CompanyProfilePatch, COMPANY_PROFILE_TEXT_KEYS } from '../domain/companyProfile';

const COUNTRY_RE = /^[A-Za-z]{2}$/;
const LOGO_MIME: Record<string, string> = { 'image/png': 'image/png', 'image/jpeg': 'image/jpeg', 'image/jpg': 'image/jpeg' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export class InvoicingController {
  constructor(
    private readonly createDraft: CreateDraftInvoice,
    private readonly finalize: FinalizeInvoice,
    private readonly payment: RecordPayment,
    private readonly send: SendInvoice,
    private readonly creditNote: IssueCreditNote,
    private readonly voidUc: VoidInvoice,
    private readonly createEstimateUc: CreateEstimate,
    private readonly convertEstimateUc: ConvertEstimateToInvoice,
    private readonly importUc: ImportInvoice,
    private readonly repo: InvoicingRepository,
    private readonly pdf: PdfRenderer,
    private readonly facturx: FacturXRenderer,
    private readonly logger: Logger,
  ) {}

  private invalid(res: Response, req: AuthzRequest, requestId: string, detail: string): void {
    res.status(422).json(ApiResponse.validationProblem(detail, req.path, [], requestId));
  }

  /** Parse + validate the draft body into a typed CreateDraftInput, or return an error string. */
  private parseDraft(body: Record<string, unknown>): { input: CreateDraftInput } | { error: string } {
    const currency = body.currency;
    if (typeof currency !== 'string' || currency.length < 1 || currency.length > 3) return { error: '`currency` must be a 1–3 char ISO code' };
    const customerName = body.customerName;
    if (typeof customerName !== 'string' || !customerName.trim()) return { error: '`customerName` is required' };
    if (!Array.isArray(body.lines) || body.lines.length === 0) return { error: '`lines` must be a non-empty array' };

    const lines: DraftLineInput[] = [];
    for (let i = 0; i < body.lines.length; i++) {
      const l = body.lines[i] as Record<string, unknown>;
      if (typeof l?.description !== 'string' || !l.description.trim()) return { error: `lines[${i}].description is required` };
      if (!isNum(l.quantity) || (l.quantity as number) < 0) return { error: `lines[${i}].quantity must be a number >= 0` };
      if (!isInt(l.unitPriceMinor)) return { error: `lines[${i}].unitPriceMinor must be an integer (minor units)` };
      if (l.taxRatePercent !== undefined && (!isNum(l.taxRatePercent) || (l.taxRatePercent as number) < 0 || (l.taxRatePercent as number) > 100)) {
        return { error: `lines[${i}].taxRatePercent must be 0–100` };
      }
      if (l.date !== undefined && (typeof l.date !== 'string' || !DATE_RE.test(l.date))) return { error: `lines[${i}].date must be ISO YYYY-MM-DD` };
      lines.push({
        description: (l.description as string).trim(),
        quantity: l.quantity as number,
        unitPriceMinor: l.unitPriceMinor as number,
        taxRatePercent: l.taxRatePercent as number | undefined,
        date: typeof l.date === 'string' ? l.date : undefined,
      });
    }

    if (body.discountMinor !== undefined && (!isInt(body.discountMinor) || (body.discountMinor as number) < 0)) return { error: '`discountMinor` must be a non-negative integer' };
    if (body.dueInDays !== undefined && (!isInt(body.dueInDays) || (body.dueInDays as number) < 0)) return { error: '`dueInDays` must be a non-negative integer' };
    if (body.taxMode !== undefined && body.taxMode !== 'exclusive' && body.taxMode !== 'inclusive') return { error: '`taxMode` must be "exclusive" or "inclusive"' };
    if (body.customerId !== undefined && body.customerId !== null && (typeof body.customerId !== 'string' || !UUID_RE.test(body.customerId))) return { error: '`customerId` must be a uuid' };
    if (body.allowDuplicate !== undefined && typeof body.allowDuplicate !== 'boolean') return { error: '`allowDuplicate` must be a boolean' };

    return {
      input: {
        currency,
        customerName: customerName.trim(),
        customerAddress: typeof body.customerAddress === 'string' ? body.customerAddress : undefined,
        customerId: (body.customerId as string | undefined) ?? null,
        lines,
        discountMinor: body.discountMinor as number | undefined,
        terms: typeof body.terms === 'string' ? body.terms : undefined,
        notes: typeof body.notes === 'string' ? body.notes : undefined,
        taxMode: body.taxMode as 'exclusive' | 'inclusive' | undefined,
        dueInDays: body.dueInDays as number | undefined,
        sellerCountry: typeof body.sellerCountry === 'string' ? body.sellerCountry : undefined,
        buyerCountry: typeof body.buyerCountry === 'string' ? body.buyerCountry : undefined,
        buyerVatNumber: typeof body.buyerVatNumber === 'string' ? body.buyerVatNumber : undefined,
        allowDuplicate: body.allowDuplicate as boolean | undefined,
      },
    };
  }

  async createDraftInvoice(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const parsed = this.parseDraft((req.body ?? {}) as Record<string, unknown>);
      if ('error' in parsed) { this.invalid(res, req, requestId, parsed.error); return; }
      const { invoice, deduped } = await this.createDraft.execute(parsed.input, req.principal?.id ?? null);
      // Dedup guard hit → an identical invoice already existed: 200 (returned existing), not 201 (created).
      res.status(deduped ? 200 : 201).json(ApiResponse.success({ invoice, deduped }, requestId));
    } catch (err) {
      this.logger.error('Failed to create draft invoice', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to create draft invoice', req.path, requestId));
    }
  }

  /** Import an EXISTING invoice (its own number + original dates + paid status) — distinct from create:
   *  no gapless number is drawn, the source document's identity is preserved. Idempotent by number. */
  async importInvoice(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const parsed = this.parseDraft(body); // same currency/customer/line shape as a draft
      if ('error' in parsed) { this.invalid(res, req, requestId, parsed.error); return; }
      if (typeof body.number !== 'string' || !body.number.trim()) { this.invalid(res, req, requestId, '`number` (the invoice\'s own number, e.g. "2026-5") is required'); return; }
      if (body.issueDate !== undefined && (typeof body.issueDate !== 'string' || !DATE_RE.test(body.issueDate))) { this.invalid(res, req, requestId, '`issueDate` must be ISO YYYY-MM-DD'); return; }
      if (body.dueDate !== undefined && (typeof body.dueDate !== 'string' || !DATE_RE.test(body.dueDate))) { this.invalid(res, req, requestId, '`dueDate` must be ISO YYYY-MM-DD'); return; }
      if (body.paidAt !== undefined && (typeof body.paidAt !== 'string' || !DATE_RE.test(body.paidAt))) { this.invalid(res, req, requestId, '`paidAt` must be ISO YYYY-MM-DD'); return; }
      if (body.paidAmountMinor !== undefined && (!isInt(body.paidAmountMinor) || (body.paidAmountMinor as number) < 0)) { this.invalid(res, req, requestId, '`paidAmountMinor` must be a non-negative integer (minor units)'); return; }

      const input: ImportInvoiceInput = {
        number: body.number.trim(),
        currency: parsed.input.currency,
        customerName: parsed.input.customerName,
        customerAddress: parsed.input.customerAddress,
        customerId: parsed.input.customerId,
        lines: parsed.input.lines,
        discountMinor: parsed.input.discountMinor,
        terms: parsed.input.terms,
        notes: parsed.input.notes,
        taxMode: parsed.input.taxMode,
        dueInDays: parsed.input.dueInDays,
        issueDate: typeof body.issueDate === 'string' ? body.issueDate : undefined,
        dueDate: typeof body.dueDate === 'string' ? body.dueDate : undefined,
        paidAmountMinor: body.paidAmountMinor as number | undefined,
        paidAt: typeof body.paidAt === 'string' ? body.paidAt : undefined,
        source: typeof body.source === 'string' ? body.source : undefined,
        sellerCountry: parsed.input.sellerCountry,
        buyerCountry: parsed.input.buyerCountry,
        buyerVatNumber: parsed.input.buyerVatNumber,
      };
      const invoice = await this.importUc.execute(input, req.principal?.id ?? null);
      res.status(201).json(ApiResponse.success({ invoice }, requestId));
    } catch (err) {
      this.logger.error('Failed to import invoice', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to import invoice', req.path, requestId));
    }
  }

  async finalizeInvoice(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const invoiceId = String(req.params.invoiceId);
    try {
      const invoice = await this.finalize.execute(invoiceId, req.principal?.id ?? null);
      res.status(200).json(ApiResponse.success({ invoice }, requestId));
    } catch (err) {
      if (err instanceof InvoiceNotFoundError) { res.status(404).json(ApiResponse.notFoundProblem('invoice', invoiceId, req.path, requestId)); return; }
      if (err instanceof InvalidInvoiceTransitionError) { res.status(409).json(ApiResponse.problemDetails('invoice-state-conflict', 'Invoice State Conflict', 409, err.message, req.path, { requestId })); return; }
      this.logger.error('Failed to finalize invoice', { error: (err as Error).message, requestId, invoiceId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to finalize invoice', req.path, requestId));
    }
  }

  async getInvoice(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const invoiceId = String(req.params.invoiceId);
    try {
      const invoice = await this.repo.getInvoice(invoiceId);
      if (!invoice) { res.status(404).json(ApiResponse.notFoundProblem('invoice', invoiceId, req.path, requestId)); return; }
      res.status(200).json(ApiResponse.success({ invoice }, requestId));
    } catch (err) {
      this.logger.error('Failed to read invoice', { error: (err as Error).message, requestId, invoiceId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read invoice', req.path, requestId));
    }
  }

  async recordPaymentInvoice(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const invoiceId = String(req.params.invoiceId);
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      if (!isInt(b.amountMinor) || (b.amountMinor as number) <= 0) { this.invalid(res, req, requestId, '`amountMinor` must be a positive integer (minor units)'); return; }
      if (b.method !== undefined && typeof b.method !== 'string') { this.invalid(res, req, requestId, '`method` must be a string'); return; }
      const invoice = await this.payment.execute(invoiceId, {
        amountMinor: b.amountMinor as number,
        method: typeof b.method === 'string' ? b.method : undefined,
        reference: typeof b.reference === 'string' ? b.reference : undefined,
        paidAt: typeof b.paidAt === 'string' ? b.paidAt : undefined,
      }, req.principal?.id ?? null);
      res.status(201).json(ApiResponse.success({ invoice }, requestId));
    } catch (err) {
      if (err instanceof InvoiceNotFoundError) { res.status(404).json(ApiResponse.notFoundProblem('invoice', invoiceId, req.path, requestId)); return; }
      if (err instanceof InvalidInvoiceTransitionError) { res.status(409).json(ApiResponse.problemDetails('invoice-state-conflict', 'Invoice State Conflict', 409, err.message, req.path, { requestId })); return; }
      this.logger.error('Failed to record payment', { error: (err as Error).message, requestId, invoiceId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to record payment', req.path, requestId));
    }
  }

  async sendInvoice(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const invoiceId = String(req.params.invoiceId);
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      if (typeof b.to !== 'string' || !b.to.trim()) { this.invalid(res, req, requestId, '`to` (recipient email) is required'); return; }
      const invoice = await this.send.execute(invoiceId, { to: b.to.trim() }, req.principal?.id ?? null);
      res.status(200).json(ApiResponse.success({ invoice }, requestId));
    } catch (err) {
      if (err instanceof InvoiceNotFoundError) { res.status(404).json(ApiResponse.notFoundProblem('invoice', invoiceId, req.path, requestId)); return; }
      if (err instanceof InvalidInvoiceTransitionError) { res.status(409).json(ApiResponse.problemDetails('invoice-state-conflict', 'Invoice State Conflict', 409, err.message, req.path, { requestId })); return; }
      this.logger.error('Failed to send invoice', { error: (err as Error).message, requestId, invoiceId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to send invoice', req.path, requestId));
    }
  }

  async issueCreditNoteForInvoice(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const invoiceId = String(req.params.invoiceId);
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      if (!isInt(b.amountMinor) || (b.amountMinor as number) <= 0) { this.invalid(res, req, requestId, '`amountMinor` must be a positive integer (minor units)'); return; }
      const result = await this.creditNote.execute(invoiceId, {
        amountMinor: b.amountMinor as number,
        reason: typeof b.reason === 'string' ? b.reason : undefined,
      }, req.principal?.id ?? null);
      res.status(201).json(ApiResponse.success(result, requestId));
    } catch (err) {
      if (err instanceof InvoiceNotFoundError) { res.status(404).json(ApiResponse.notFoundProblem('invoice', invoiceId, req.path, requestId)); return; }
      if (err instanceof InvalidInvoiceTransitionError) { res.status(409).json(ApiResponse.problemDetails('invoice-state-conflict', 'Invoice State Conflict', 409, err.message, req.path, { requestId })); return; }
      if (/invalid credit note/.test((err as Error).message)) { this.invalid(res, req, requestId, (err as Error).message); return; }
      this.logger.error('Failed to issue credit note', { error: (err as Error).message, requestId, invoiceId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to issue credit note', req.path, requestId));
    }
  }

  async voidInvoice(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const invoiceId = String(req.params.invoiceId);
    try {
      const invoice = await this.voidUc.execute(invoiceId, req.principal?.id ?? null);
      res.status(200).json(ApiResponse.success({ invoice }, requestId));
    } catch (err) {
      if (err instanceof InvoiceNotFoundError) { res.status(404).json(ApiResponse.notFoundProblem('invoice', invoiceId, req.path, requestId)); return; }
      if (err instanceof InvalidInvoiceTransitionError) { res.status(409).json(ApiResponse.problemDetails('invoice-state-conflict', 'Invoice State Conflict', 409, err.message, req.path, { requestId })); return; }
      this.logger.error('Failed to void invoice', { error: (err as Error).message, requestId, invoiceId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to void invoice', req.path, requestId));
    }
  }

  async createEstimateInvoice(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const parsed = this.parseDraft(body); // same line/customer/currency shape as a draft invoice
      if ('error' in parsed) { this.invalid(res, req, requestId, parsed.error); return; }
      const estimate = await this.createEstimateUc.execute({
        currency: parsed.input.currency,
        customerName: parsed.input.customerName,
        customerId: parsed.input.customerId,
        lines: parsed.input.lines,
        discountMinor: parsed.input.discountMinor,
        notes: parsed.input.notes,
        validUntil: typeof body.validUntil === 'string' ? body.validUntil : undefined,
      }, req.principal?.id ?? null);
      res.status(201).json(ApiResponse.success({ estimate }, requestId));
    } catch (err) {
      this.logger.error('Failed to create estimate', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to create estimate', req.path, requestId));
    }
  }

  async getEstimate(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const estimateId = String(req.params.estimateId);
    try {
      const estimate = await this.repo.getEstimate(estimateId);
      if (!estimate) { res.status(404).json(ApiResponse.notFoundProblem('estimate', estimateId, req.path, requestId)); return; }
      res.status(200).json(ApiResponse.success({ estimate }, requestId));
    } catch (err) {
      this.logger.error('Failed to read estimate', { error: (err as Error).message, requestId, estimateId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read estimate', req.path, requestId));
    }
  }

  async convertEstimate(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const estimateId = String(req.params.estimateId);
    try {
      const result = await this.convertEstimateUc.execute(estimateId, req.principal?.id ?? null);
      res.status(201).json(ApiResponse.success(result, requestId));
    } catch (err) {
      if (err instanceof EstimateNotFoundError) { res.status(404).json(ApiResponse.notFoundProblem('estimate', estimateId, req.path, requestId)); return; }
      this.logger.error('Failed to convert estimate', { error: (err as Error).message, requestId, estimateId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to convert estimate', req.path, requestId));
    }
  }

  /** AR-aging summary — per-currency buckets over open invoices, as of today. Read-only, member-gated. */
  async getSummary(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const asOf = new Date().toISOString().slice(0, 10);
      const aging = await this.repo.getAraging(asOf);
      res.status(200).json(ApiResponse.success({ aging, asOf }, requestId));
    } catch (err) {
      this.logger.error('Failed to compute AR aging', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to compute AR aging', req.path, requestId));
    }
  }

  /** Render + stream the invoice PDF (server-delivers-bytes). Member-gated; the FE opens/downloads it. */
  async getInvoicePdf(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const invoiceId = String(req.params.invoiceId);
    try {
      const invoice = await this.repo.getInvoice(invoiceId);
      if (!invoice) { res.status(404).json(ApiResponse.notFoundProblem('invoice', invoiceId, req.path, requestId)); return; }
      const profile = await this.repo.getCompanyProfile();
      const doc = await this.pdf.renderInvoice(invoice, profile);
      res.setHeader('Content-Type', doc.mimeType);
      res.setHeader('Content-Disposition', `inline; filename="${doc.filename}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).send(Buffer.from(doc.bytes));
    } catch (err) {
      this.logger.error('Failed to render invoice PDF', { error: (err as Error).message, requestId, invoiceId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to render invoice PDF', req.path, requestId));
    }
  }

  /** Render + stream the Factur-X PDF (branded PDF + embedded EN-16931 CII XML). */
  async getInvoiceFacturX(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const invoiceId = String(req.params.invoiceId);
    try {
      const invoice = await this.repo.getInvoice(invoiceId);
      if (!invoice) { res.status(404).json(ApiResponse.notFoundProblem('invoice', invoiceId, req.path, requestId)); return; }
      const profile = await this.repo.getCompanyProfile();
      const doc = await this.facturx.render(invoice, profile);
      res.setHeader('Content-Type', doc.mimeType);
      res.setHeader('Content-Disposition', `inline; filename="${doc.filename}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).send(Buffer.from(doc.bytes));
    } catch (err) {
      this.logger.error('Failed to render Factur-X', { error: (err as Error).message, requestId, invoiceId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to render Factur-X', req.path, requestId));
    }
  }

  // ── company profile (seller identity + branding) ──────────────────────────────────────────────────
  /** JSON projection of the profile — the text fields + whether a logo is set (never the bytes). */
  private profileJson(p: CompanyProfile | null): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const k of COMPANY_PROFILE_TEXT_KEYS) out[k] = p ? p[k] ?? null : null;
    out.hasLogo = !!p?.logo;
    out.logoMime = p?.logo?.mime ?? null;
    return out;
  }

  async getCompanyProfile(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const profile = await this.repo.getCompanyProfile();
      res.status(200).json(ApiResponse.success({ profile: this.profileJson(profile) }, requestId));
    } catch (err) {
      this.logger.error('Failed to read company profile', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read company profile', req.path, requestId));
    }
  }

  async updateCompanyProfile(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const patch: CompanyProfilePatch = {};
      for (const k of COMPANY_PROFILE_TEXT_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(b, k)) continue;
        const v = b[k];
        if (v !== null && typeof v !== 'string') { this.invalid(res, req, requestId, `\`${k}\` must be a string or null`); return; }
        if (k === 'countryCode' && typeof v === 'string' && v.trim() !== '' && !COUNTRY_RE.test(v.trim())) {
          this.invalid(res, req, requestId, '`countryCode` must be a 2-letter ISO country code'); return;
        }
        patch[k] = v === null ? null : (k === 'countryCode' ? (v as string).trim().toUpperCase() : (v as string));
      }
      const profile = await this.repo.upsertCompanyProfile(patch);
      res.status(200).json(ApiResponse.success({ profile: this.profileJson(profile) }, requestId));
    } catch (err) {
      this.logger.error('Failed to update company profile', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to update company profile', req.path, requestId));
    }
  }

  /** Store the uploaded logo bytes (express.raw body). Content-Type must be image/png or image/jpeg. */
  async uploadCompanyLogo(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const ct = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const mime = LOGO_MIME[ct];
      if (!mime) { this.invalid(res, req, requestId, 'logo must be uploaded as image/png or image/jpeg'); return; }
      const body = req.body as unknown;
      if (!Buffer.isBuffer(body) || body.length === 0) { this.invalid(res, req, requestId, 'request body must be the raw image bytes'); return; }
      await this.repo.setCompanyLogo({ bytes: new Uint8Array(body), mime });
      res.status(200).json(ApiResponse.success({ logoMime: mime }, requestId));
    } catch (err) {
      this.logger.error('Failed to upload company logo', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to upload company logo', req.path, requestId));
    }
  }

  async deleteCompanyLogo(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      await this.repo.setCompanyLogo(null);
      res.status(200).json(ApiResponse.success({ hasLogo: false }, requestId));
    } catch (err) {
      this.logger.error('Failed to clear company logo', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to clear company logo', req.path, requestId));
    }
  }

  /** Stream the stored logo bytes (for the settings preview). 404 when no logo is set. */
  async getCompanyLogo(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const profile = await this.repo.getCompanyProfile();
      if (!profile?.logo) { res.status(404).json(ApiResponse.notFoundProblem('company-logo', 'logo', req.path, requestId)); return; }
      res.setHeader('Content-Type', profile.logo.mime);
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).send(Buffer.from(profile.logo.bytes));
    } catch (err) {
      this.logger.error('Failed to read company logo', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read company logo', req.path, requestId));
    }
  }
}
