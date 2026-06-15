// 🟡 INFRASTRUCTURE — PDF/A-3b hardening for the Factur-X document (INVOICING-ENGINE-SPEC §16).
//
// Turns a plain (but embedded-font) PDF into a conformant PDF/A-3b carrier for the EN-16931 CII XML:
//   • OutputIntent    — embeds the sRGB ICC profile + the GTS_PDFA1 intent (device-independent colour, §6.2.2)
//   • XMP metadata    — pdfaid part=3 / conformance=B + the Factur-X extension schema (the fx: namespace)
//   • Associated file — factur-x.xml as an EmbeddedFile, referenced from BOTH the EmbeddedFiles name tree
//     AND the catalog /AF array (PDF/A-3 §6.8), AFRelationship=Alternative (the XML is an alt rendering of
//     the same invoice — the relationship Factur-X mandates).
//   • Document /ID    — a stable file identifier derived from the invoice id.
//
// pdf-lib has no XMP / OutputIntent / AF helpers, so this assembles them with the low-level object API.
// The fonts must ALREADY be embedded by the renderer (PDF/A forbids the base-14). The final veraPDF /
// Schematron pass is the external validation gate (a Java tool, not bundled in-process).

import { PDFDocument, PDFName, PDFString, PDFHexString } from 'pdf-lib';
import { SRGB_ICC } from './assets/pdfaAssets';

const FX_NS = 'urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#';

function pdfDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}+00'00'`;
}
function xescape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildXmp(opts: { title: string; createdIso: string; conformanceLevel: string }): string {
  const { title, createdIso, conformanceLevel } = opts;
  return `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">${xescape(title)}</rdf:li></rdf:Alt></dc:title>
   <dc:creator><rdf:Seq><rdf:li>Nomik</rdf:li></rdf:Seq></dc:creator>
  </rdf:Description>
  <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/">
   <xmp:CreatorTool>Nomik Invoicing</xmp:CreatorTool>
   <xmp:CreateDate>${createdIso}</xmp:CreateDate>
   <xmp:ModifyDate>${createdIso}</xmp:ModifyDate>
  </rdf:Description>
  <rdf:Description rdf:about="" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
   <pdf:Producer>Nomik Invoicing</pdf:Producer>
  </rdf:Description>
  <rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/">
   <pdfaid:part>3</pdfaid:part>
   <pdfaid:conformance>B</pdfaid:conformance>
  </rdf:Description>
  <rdf:Description rdf:about="" xmlns:fx="${FX_NS}">
   <fx:DocumentType>INVOICE</fx:DocumentType>
   <fx:DocumentFileName>factur-x.xml</fx:DocumentFileName>
   <fx:Version>1.0</fx:Version>
   <fx:ConformanceLevel>${xescape(conformanceLevel)}</fx:ConformanceLevel>
  </rdf:Description>
  <rdf:Description rdf:about="" xmlns:pdfaExtension="http://www.aiim.org/pdfa/ns/extension/" xmlns:pdfaSchema="http://www.aiim.org/pdfa/ns/schema#" xmlns:pdfaProperty="http://www.aiim.org/pdfa/ns/property#">
   <pdfaExtension:schemas>
    <rdf:Bag>
     <rdf:li rdf:parseType="Resource">
      <pdfaSchema:schema>Factur-X PDFA Extension Schema</pdfaSchema:schema>
      <pdfaSchema:namespaceURI>${FX_NS}</pdfaSchema:namespaceURI>
      <pdfaSchema:prefix>fx</pdfaSchema:prefix>
      <pdfaSchema:property>
       <rdf:Seq>
        <rdf:li rdf:parseType="Resource"><pdfaProperty:name>DocumentFileName</pdfaProperty:name><pdfaProperty:valueType>Text</pdfaProperty:valueType><pdfaProperty:category>external</pdfaProperty:category><pdfaProperty:description>Name of the embedded XML invoice file</pdfaProperty:description></rdf:li>
        <rdf:li rdf:parseType="Resource"><pdfaProperty:name>DocumentType</pdfaProperty:name><pdfaProperty:valueType>Text</pdfaProperty:valueType><pdfaProperty:category>external</pdfaProperty:category><pdfaProperty:description>INVOICE</pdfaProperty:description></rdf:li>
        <rdf:li rdf:parseType="Resource"><pdfaProperty:name>Version</pdfaProperty:name><pdfaProperty:valueType>Text</pdfaProperty:valueType><pdfaProperty:category>external</pdfaProperty:category><pdfaProperty:description>The version of the Factur-X XML schema</pdfaProperty:description></rdf:li>
        <rdf:li rdf:parseType="Resource"><pdfaProperty:name>ConformanceLevel</pdfaProperty:name><pdfaProperty:valueType>Text</pdfaProperty:valueType><pdfaProperty:category>external</pdfaProperty:category><pdfaProperty:description>The conformance level of the embedded XML</pdfaProperty:description></rdf:li>
       </rdf:Seq>
      </pdfaSchema:property>
     </rdf:li>
    </rdf:Bag>
   </pdfaExtension:schemas>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
}

export interface PdfA3bOptions {
  invoiceId: string;
  invoiceNumber: string;
  /** The EN-16931 CII XML to embed as factur-x.xml. */
  xml: string;
  /** Factur-X conformance level the embedded XML satisfies. Default 'EN 16931'. */
  conformanceLevel?: string;
}

/** Mutate `doc` into a PDF/A-3b Factur-X carrier (embeds the ICC OutputIntent, XMP, the XML associated
 *  file, and a stable document id). The caller MUST already have embedded every font. */
export function applyFacturXPdfA3b(doc: PDFDocument, opts: PdfA3bOptions): void {
  const ctx = doc.context;
  const now = new Date();
  const conformanceLevel = opts.conformanceLevel ?? 'EN 16931';

  // Info dict — kept consistent with the XMP below (veraPDF cross-checks shared keys).
  doc.setTitle(`Invoice ${opts.invoiceNumber}`);
  doc.setAuthor('Nomik');
  doc.setCreator('Nomik Invoicing');
  doc.setProducer('Nomik Invoicing');
  doc.setCreationDate(now);
  doc.setModificationDate(now);

  // OutputIntent — embed the sRGB ICC profile (device-independent colour). /N 3 = RGB components.
  const iccStream = ctx.flateStream(SRGB_ICC, { N: 3 });
  const iccRef = ctx.register(iccStream);
  const outputIntent = ctx.obj({
    Type: 'OutputIntent',
    S: 'GTS_PDFA1',
    OutputConditionIdentifier: PDFString.of('sRGB'),
    Info: PDFString.of('sRGB IEC61966-2.1'),
    RegistryName: PDFString.of('http://www.color.org'),
    DestOutputProfile: iccRef,
  });
  doc.catalog.set(PDFName.of('OutputIntents'), ctx.obj([ctx.register(outputIntent)]));

  // factur-x.xml as an EmbeddedFile + Filespec, referenced from the name tree AND catalog /AF (§6.8).
  const xmlBytes = new TextEncoder().encode(opts.xml);
  const efStream = ctx.flateStream(xmlBytes, {
    Type: 'EmbeddedFile',
    Subtype: 'text/xml',
    Params: { ModDate: PDFString.of(pdfDate(now)), Size: xmlBytes.length },
  });
  const efRef = ctx.register(efStream);
  const fileSpec = ctx.obj({
    Type: 'Filespec',
    F: PDFString.of('factur-x.xml'),
    UF: PDFString.of('factur-x.xml'),
    AFRelationship: 'Alternative',
    Desc: PDFString.of('Factur-X EN 16931 invoice (CII)'),
    EF: { F: efRef, UF: efRef },
  });
  const fsRef = ctx.register(fileSpec);
  doc.catalog.set(PDFName.of('AF'), ctx.obj([fsRef]));
  doc.catalog.set(PDFName.of('Names'), ctx.obj({ EmbeddedFiles: { Names: [PDFString.of('factur-x.xml'), fsRef] } }));

  // XMP metadata stream — UNCOMPRESSED (PDF/A requires it readable without decode; ctx.stream is raw).
  const xmp = buildXmp({ title: `Invoice ${opts.invoiceNumber}`, createdIso: now.toISOString().replace(/\.\d{3}Z$/, 'Z'), conformanceLevel });
  const metaStream = ctx.stream(xmp, { Type: 'Metadata', Subtype: 'XML' });
  doc.catalog.set(PDFName.of('Metadata'), ctx.register(metaStream));

  // Stable document /ID from the invoice id (PDF/A requires a file identifier in the trailer).
  const idHex = opts.invoiceId.replace(/[^0-9a-fA-F]/g, '').padEnd(32, '0').slice(0, 32).toUpperCase();
  const idStr = PDFHexString.of(idHex);
  ctx.trailerInfo.ID = ctx.obj([idStr, idStr]);
}
