// 🟢 DOMAIN LAYER — INVOICING ENGINE: Factur-X / EN-16931 CII XML (INVOICING-ENGINE-SPEC §16, §15.6).
//
// Builds a UN/CEFACT CrossIndustryInvoice (CII) document from an Invoice — the machine-readable half of a
// Factur-X e-invoice (FR/EU). PURE + well-formed; amounts are MAJOR units (decimal) per CII.
//
// ⚠️ HONEST SCOPE: this is the CII STRUCTURE carrying the core BT-* fields (number, dates, currency,
// seller/buyer, lines, VAT breakdown, monetary summation) — enough to embed and exchange. The PDF/A-3b
// carrier IS now conformant (XMP pdfaid part=3/conformance=B + the Factur-X extension schema, an sRGB ICC
// OutputIntent, embedded subset fonts, and the factur-x.xml associated file via catalog /AF +
// AFRelationship=Alternative — see infrastructure/pdfA.ts). What is NOT yet certified: full EN-16931
// mandatory-field coverage + the official Schematron + a veraPDF validation gate in CI (external Java
// validators, run outside this process). The seller identity (Name/VAT/address — BT-27/BT-31) comes from
// workspace billing settings (P1); until then it is a placeholder the caller can override.

import type { Invoice } from './types';

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** minor units → CII decimal string (major units, 2 dp). */
const amt = (minor: number): string => (minor / 100).toFixed(2);
/** ISO YYYY-MM-DD → CII date format "102" (YYYYMMDD). */
const dt = (iso: string | null): string => (iso ? iso.replace(/-/g, '') : '');

export interface FacturXSeller {
  name: string;
  vatId?: string;
  countryCode?: string;
}

const DEFAULT_SELLER: FacturXSeller = { name: 'Your Business', countryCode: 'FR' };

export function buildCiiXml(invoice: Invoice, seller: FacturXSeller = DEFAULT_SELLER): string {
  const cur = esc(invoice.currency || 'EUR');
  const lines = invoice.lines.map((l, i) => `
      <ram:IncludedSupplyChainTradeLineItem>
        <ram:AssociatedDocumentLineDocument><ram:LineID>${i + 1}</ram:LineID></ram:AssociatedDocumentLineDocument>
        <ram:SpecifiedTradeProduct><ram:Name>${esc(l.description)}</ram:Name></ram:SpecifiedTradeProduct>
        <ram:SpecifiedLineTradeAgreement>
          <ram:NetPriceProductTradePrice><ram:ChargeAmount>${amt(l.unitPriceMinor)}</ram:ChargeAmount></ram:NetPriceProductTradePrice>
        </ram:SpecifiedLineTradeAgreement>
        <ram:SpecifiedLineTradeDelivery><ram:BilledQuantity unitCode="C62">${l.quantity}</ram:BilledQuantity></ram:SpecifiedLineTradeDelivery>
        <ram:SpecifiedLineTradeSettlement>
          <ram:ApplicableTradeTax>
            <ram:TypeCode>VAT</ram:TypeCode>
            <ram:CategoryCode>${l.taxRatePercent > 0 ? 'S' : 'Z'}</ram:CategoryCode>
            <ram:RateApplicablePercent>${l.taxRatePercent.toFixed(2)}</ram:RateApplicablePercent>
          </ram:ApplicableTradeTax>
          <ram:SpecifiedTradeSettlementLineMonetarySummation><ram:LineTotalAmount>${amt(l.amountMinor)}</ram:LineTotalAmount></ram:SpecifiedTradeSettlementLineMonetarySummation>
        </ram:SpecifiedLineTradeSettlement>
      </ram:IncludedSupplyChainTradeLineItem>`).join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rsm:CrossIndustryInvoice xmlns:rsm="urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100" xmlns:ram="urn:un:unece:uncefact:data:standard:ReusableAggregateBusinessInformationEntity:100" xmlns:udt="urn:un:unece:uncefact:data:standard:UnqualifiedDataType:100">
  <rsm:ExchangedDocumentContext>
    <ram:GuidelineSpecifiedDocumentContextParameter><ram:ID>urn:cen.eu:en16931:2017</ram:ID></ram:GuidelineSpecifiedDocumentContextParameter>
  </rsm:ExchangedDocumentContext>
  <rsm:ExchangedDocument>
    <ram:ID>${esc(invoice.number ?? '')}</ram:ID>
    <ram:TypeCode>380</ram:TypeCode>
    <ram:IssueDateTime><udt:DateTimeString format="102">${dt(invoice.issueDate)}</udt:DateTimeString></ram:IssueDateTime>
  </rsm:ExchangedDocument>
  <rsm:SupplyChainTradeTransaction>${lines}
    <ram:ApplicableHeaderTradeAgreement>
      <ram:SellerTradeParty>
        <ram:Name>${esc(seller.name)}</ram:Name>
        ${seller.vatId ? `<ram:SpecifiedTaxRegistration><ram:ID schemeID="VA">${esc(seller.vatId)}</ram:ID></ram:SpecifiedTaxRegistration>` : ''}
        ${seller.countryCode ? `<ram:PostalTradeAddress><ram:CountryID>${esc(seller.countryCode)}</ram:CountryID></ram:PostalTradeAddress>` : ''}
      </ram:SellerTradeParty>
      <ram:BuyerTradeParty><ram:Name>${esc(invoice.customerName)}</ram:Name></ram:BuyerTradeParty>
    </ram:ApplicableHeaderTradeAgreement>
    <ram:ApplicableHeaderTradeDelivery/>
    <ram:ApplicableHeaderTradeSettlement>
      <ram:InvoiceCurrencyCode>${cur}</ram:InvoiceCurrencyCode>
      <ram:ApplicableTradeTax>
        <ram:CalculatedAmount>${amt(invoice.taxTotalMinor)}</ram:CalculatedAmount>
        <ram:TypeCode>VAT</ram:TypeCode>
        <ram:BasisAmount>${amt(invoice.subtotalMinor)}</ram:BasisAmount>
      </ram:ApplicableTradeTax>
      <ram:SpecifiedTradeSettlementHeaderMonetarySummation>
        <ram:LineTotalAmount>${amt(invoice.subtotalMinor)}</ram:LineTotalAmount>
        <ram:TaxBasisTotalAmount>${amt(invoice.subtotalMinor - invoice.discountMinor)}</ram:TaxBasisTotalAmount>
        <ram:TaxTotalAmount currencyID="${cur}">${amt(invoice.taxTotalMinor)}</ram:TaxTotalAmount>
        <ram:GrandTotalAmount>${amt(invoice.totalMinor)}</ram:GrandTotalAmount>
        <ram:TotalPrepaidAmount>${amt(invoice.amountPaidMinor)}</ram:TotalPrepaidAmount>
        <ram:DuePayableAmount>${amt(invoice.balanceDueMinor)}</ram:DuePayableAmount>
      </ram:SpecifiedTradeSettlementHeaderMonetarySummation>
    </ram:ApplicableHeaderTradeSettlement>
  </rsm:SupplyChainTradeTransaction>
</rsm:CrossIndustryInvoice>`;
}
