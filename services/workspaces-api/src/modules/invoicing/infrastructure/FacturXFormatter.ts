// 🟡 INFRASTRUCTURE LAYER — INVOICING ENGINE: the Factur-X EInvoiceFormatter port impl.
// Produces the EN-16931 CII XML (structure; see domain/facturX.ts for the honest conformance scope).

import type { EInvoiceFormatter, StructuredInvoice } from '../domain/ports';
import type { Invoice } from '../domain/types';
import { buildCiiXml, type FacturXSeller } from '../domain/facturX';

export class FacturXFormatter implements EInvoiceFormatter {
  constructor(private readonly seller?: FacturXSeller) {}
  async format(invoice: Invoice, seller?: FacturXSeller): Promise<StructuredInvoice> {
    return { xml: buildCiiXml(invoice, seller ?? this.seller), mimeType: 'application/xml', standard: 'factur-x-en16931' };
  }
}
