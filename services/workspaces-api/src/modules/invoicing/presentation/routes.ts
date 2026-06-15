// 🔴 PRESENTATION LAYER — invoicing routes + composition root (INVOICING-ENGINE-SPEC P1).
//
// Mounted at /v1 in server.ts via the container (TYPES.InvoicingRoutes → wireInvoicingModule). Every
// route runs requireRole('member') + workspaceContext (FORCEd RLS); writes add requireWorkspaceActive +
// a per-principal write limiter. The literal `/invoices` precedes `/invoices/:invoiceId`, so no match-
// order hazard. Reads of the invoice LIST use the generic records surface (object_type='invoice',
// read-only because it's managed) — this module owns the WRITE door + the computed-aggregate read.

import { Router, raw, type RequestHandler } from 'express';
import { Database, requireRole, requireWorkspaceActive, workspaceContext, rateLimit } from '@nomik/platform';
import type { Logger } from 'winston';
import { InvoicingController } from './InvoicingController';
import { PostgresInvoicingRepository } from '../infrastructure/PostgresInvoicingRepository';
import { PdfInvoiceRenderer } from '../infrastructure/PdfInvoiceRenderer';
import { FacturXRenderer } from '../infrastructure/FacturXRenderer';
import { FacturXFormatter } from '../infrastructure/FacturXFormatter';
import { CreateDraftInvoice } from '../application/CreateDraftInvoice';
import { FinalizeInvoice } from '../application/FinalizeInvoice';
import { RecordPayment } from '../application/RecordPayment';
import { SendInvoice } from '../application/SendInvoice';
import { IssueCreditNote } from '../application/IssueCreditNote';
import { VoidInvoice } from '../application/VoidInvoice';
import { CreateEstimate } from '../application/CreateEstimate';
import { ConvertEstimateToInvoice } from '../application/ConvertEstimateToInvoice';
import { ImportInvoice } from '../application/ImportInvoice';
import { OssVatTaxProvider } from '../domain/ossVatTax';
import { PlatformEmailProvider } from '../infrastructure/PlatformEmailProvider';
import { requireModuleEntitlement } from '../../suite/requireModuleEntitlement';
import { FeatureFlagReader } from '../../suite/FeatureFlagReader';
import type { EntitlementService } from '@application/services/EntitlementService';

export function createInvoicingRoutes(controller: InvoicingController, authMiddleware: RequestHandler, db: Database, gate: RequestHandler): Router {
  const router = Router({ mergeParams: true });

  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);
  const limitWrite = rateLimit({ by: 'principal', max: 60, windowMs: 60_000 });

  router.post('/workspaces/:id/invoices', authMiddleware, member, scoped, gate, active, limitWrite, (req, res) =>
    controller.createDraftInvoice(req as never, res));
  // Literal /import BEFORE /:invoiceId/* — import an existing invoice (own number/dates/paid), no gapless draw.
  router.post('/workspaces/:id/invoices/import', authMiddleware, member, scoped, gate, active, limitWrite, (req, res) =>
    controller.importInvoice(req as never, res));
  router.post('/workspaces/:id/invoices/:invoiceId/finalize', authMiddleware, member, scoped, gate, active, limitWrite, (req, res) =>
    controller.finalizeInvoice(req as never, res));
  router.post('/workspaces/:id/invoices/:invoiceId/payments', authMiddleware, member, scoped, gate, active, limitWrite, (req, res) =>
    controller.recordPaymentInvoice(req as never, res));
  router.post('/workspaces/:id/invoices/:invoiceId/send', authMiddleware, member, scoped, gate, active, limitWrite, (req, res) =>
    controller.sendInvoice(req as never, res));
  router.post('/workspaces/:id/invoices/:invoiceId/credit-notes', authMiddleware, member, scoped, gate, active, limitWrite, (req, res) =>
    controller.issueCreditNoteForInvoice(req as never, res));
  router.post('/workspaces/:id/invoices/:invoiceId/void', authMiddleware, member, scoped, gate, active, limitWrite, (req, res) =>
    controller.voidInvoice(req as never, res));
  // Literal /summary BEFORE /:invoiceId — Express match order is load-bearing (else :invoiceId='summary').
  router.get('/workspaces/:id/invoices/summary', authMiddleware, member, scoped, gate, (req, res) =>
    controller.getSummary(req as never, res));

  // Estimates / quotes (own gapless EST- series) → convert to an invoice draft.
  router.post('/workspaces/:id/estimates', authMiddleware, member, scoped, gate, active, limitWrite, (req, res) =>
    controller.createEstimateInvoice(req as never, res));
  router.get('/workspaces/:id/estimates/:estimateId', authMiddleware, member, scoped, gate, (req, res) =>
    controller.getEstimate(req as never, res));
  router.post('/workspaces/:id/estimates/:estimateId/convert', authMiddleware, member, scoped, gate, active, limitWrite, (req, res) =>
    controller.convertEstimate(req as never, res));
  router.get('/workspaces/:id/invoices/:invoiceId', authMiddleware, member, scoped, gate, (req, res) =>
    controller.getInvoice(req as never, res));
  // Distinct trailing segment → no match-order hazard with /:invoiceId. Server renders + streams the PDF.
  router.get('/workspaces/:id/invoices/:invoiceId/pdf', authMiddleware, member, scoped, gate, (req, res) =>
    controller.getInvoicePdf(req as never, res));
  router.get('/workspaces/:id/invoices/:invoiceId/facturx', authMiddleware, member, scoped, gate, (req, res) =>
    controller.getInvoiceFacturX(req as never, res));

  // Company profile (seller identity + branding) — read by the renderer to brand the PDF + Factur-X.
  // Distinct `/invoicing/` segment → no match-order hazard with `/invoices`. The logo is raw image bytes.
  const logoBody = raw({ type: ['image/png', 'image/jpeg', 'image/jpg'], limit: '3mb' });
  router.get('/workspaces/:id/invoicing/company-profile', authMiddleware, member, scoped, gate, (req, res) =>
    controller.getCompanyProfile(req as never, res));
  router.put('/workspaces/:id/invoicing/company-profile', authMiddleware, member, scoped, gate, active, limitWrite, (req, res) =>
    controller.updateCompanyProfile(req as never, res));
  router.get('/workspaces/:id/invoicing/company-profile/logo', authMiddleware, member, scoped, gate, (req, res) =>
    controller.getCompanyLogo(req as never, res));
  router.put('/workspaces/:id/invoicing/company-profile/logo', authMiddleware, member, scoped, gate, active, limitWrite, logoBody, (req, res) =>
    controller.uploadCompanyLogo(req as never, res));
  router.delete('/workspaces/:id/invoicing/company-profile/logo', authMiddleware, member, scoped, gate, active, limitWrite, (req, res) =>
    controller.deleteCompanyLogo(req as never, res));

  return router;
}

// Composition root — server.ts wires ONE line via the container: wireInvoicingModule(db, logger, auth).
export function wireInvoicingModule(db: Database, logger: Logger, authMiddleware: RequestHandler, entitlements: EntitlementService): Router {
  const repo = new PostgresInvoicingRepository(db, logger);
  const tax = new OssVatTaxProvider(); // real EU/UK VAT + intra-EU reverse charge (was PassthroughTaxProvider)
  const pdf = new PdfInvoiceRenderer();
  const controller = new InvoicingController(
    new CreateDraftInvoice(repo, tax),
    new FinalizeInvoice(repo),
    new RecordPayment(repo),
    new SendInvoice(repo, pdf, new PlatformEmailProvider()),
    new IssueCreditNote(repo),
    new VoidInvoice(repo),
    new CreateEstimate(repo, tax),
    new ConvertEstimateToInvoice(repo),
    new ImportInvoice(repo, tax),
    repo,
    pdf,
    new FacturXRenderer(pdf, new FacturXFormatter()),
    logger,
  );
  // SERVER-SIDE entitlement fence — finance is a paid suite module. The FE FeatureGate only HIDES the
  // surface; this ENFORCES it, so a direct API call (or an agent's invoice_* MCP tool) in a workspace
  // whose plan doesn't carry `finance` is refused (403), not silently allowed.
  const gate = requireModuleEntitlement(entitlements, new FeatureFlagReader(db, logger), 'finance', logger);
  return createInvoicingRoutes(controller, authMiddleware, db, gate);
}
