// test:context-attachments — P3/G attachments as first-class documents. Hermetic (fake source/parser/
// records/graph/resolver; no network, no unpdf, no DB). Proves: classify by evidence (mime + filename),
// extract money/date/ref facts, sensitivity tiers; and end-to-end an INVOICE pdf becomes a `document`
// record + its money/deadline project onto the counterpart as higher-confidence facts (the REAL source),
// while a SENSITIVE id is recorded but NEVER parsed, a consent-held message is skipped, and bytes/full
// text are never stored (only facts + a pointer).
//
//   tsx test/context-attachments-test.ts

import { classifyDocument, extractDocFacts, documentSensitivity, isParseable, type AttachmentMeta } from '../src/modules/context/domain/attachment';
import { ingestAttachments, type AttachmentSource, type DocumentParser, type DocumentRecordsPort } from '../src/modules/context/application/IngestAttachments';
import type { GraphWriter, EntityResolver } from '../src/modules/context/application/ComprehendMailbox';
import type { ComprehensionEdge } from '../src/modules/context/application/ComprehendNeedsYou';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

// ── domain: classify · extract · sensitivity ────────────────────────────────
console.log('\n# classify + extract');
ok(classifyDocument('INV-1042.pdf', 'application/pdf') === 'invoice', 'an invoice filename → invoice');
ok(classifyDocument('Bail-signe.pdf', 'application/pdf') === 'contract', 'a lease/contract filename → contract');
ok(classifyDocument('passport.pdf', 'application/pdf') === 'id', 'a passport → id (sensitive)');
ok(classifyDocument('data.csv', 'text/csv') === 'sheet', 'csv → sheet (mime-first)');
ok(classifyDocument('photo.jpg', 'image/jpeg') === 'image', 'an image mime → image');
ok(classifyDocument('notes.pdf', 'application/pdf') === 'report', 'a generic pdf → report (no kind word)');

const facts = extractDocFacts('Facture INV-1042 — total 4 800,00 EUR, échéance 2026-04-30. Merci.');
ok(facts.amounts.some((a) => a === '4800eur'), 'money extracted (language-agnostic amount+currency)', facts.amounts.join(','));
ok(facts.dates.includes('2026-04-30'), 'a due date is extracted', facts.dates.join(','));
ok(facts.refs.includes('1042'), 'the invoice reference is extracted', facts.refs.join(','));

ok(documentSensitivity('invoice') === 'financial' && documentSensitivity('id') === 'sensitive' && documentSensitivity('report') === 'normal',
  'sensitivity tiers: invoice=financial · id=sensitive · report=normal');
ok(isParseable({ attachmentId: 'a', filename: 'x.pdf', mimeType: 'application/pdf', size: 1000 }) && !isParseable({ attachmentId: 'b', filename: 'big.pdf', mimeType: 'application/pdf', size: 99_000_000 }),
  'parseable pdf within budget; an oversized one is skipped');

// ── integration: ingest → document nodes + projected facts ──────────────────
void (async () => {
  console.log('\n# ingestAttachments — documents + facts on the counterpart');
  const att = (filename: string, mimeType: string): AttachmentMeta => ({ attachmentId: filename, filename, mimeType, size: 1000 });
  const source: AttachmentSource = {
    listAttachments: async () => [att('INV-1042.pdf', 'application/pdf'), att('passport.pdf', 'application/pdf')],
    getAttachment: async () => new Uint8Array([1, 2, 3]),
  };
  const parser: DocumentParser = { parse: async () => 'Invoice INV-1042 total 4,800 EUR due 2026-04-30' };
  const recs: Array<{ objectType: string; fields: Record<string, unknown> }> = [];
  const records: DocumentRecordsPort = { createRecord: async (i) => { recs.push(i); return { id: 'doc' + recs.length }; } };
  const edges: ComprehensionEdge[] = [];
  const graph: GraphWriter = { addEdge: async (e) => { edges.push(e); return { id: 'e' }; } };
  const resolver: EntityResolver = { byEmail: async () => 'rec-cp', byNameOrDomain: async () => null };

  const r = await ingestAttachments({
    threads: [{ threadId: 't1', messageIds: ['m1'], counterpartEmail: 'cp@x.co' }],
    source, parser, records, graph, resolver, ownerPrincipalId: 'o',
  });
  ok(r.documents === 2, 'both attachments became document records (invoice + id)', `docs=${r.documents}`);
  const inv = recs.find((x) => x.fields.kind === 'invoice');
  const id = recs.find((x) => x.fields.kind === 'id');
  ok(!!inv && Array.isArray(inv.fields.amounts) && (inv.fields.amounts as string[]).length > 0, 'the invoice doc carries the EXTRACTED amounts (parsed)');
  ok(!!id && (id.fields.amounts as string[]).length === 0 && id.fields.sensitivity === 'sensitive', 'the ID doc is recorded but NOT parsed (sensitive → no facts)');
  ok(recs.every((x) => !('bytes' in x.fields) && !('text' in x.fields) && typeof x.fields.message_id === 'string'),
    'no bytes / no full text stored — only facts + a pointer (message_id/attachment_id)');
  const preds = edges.map((e) => e.predicate);
  const docEdges = edges.filter((e) => e.predicate === 'document');
  ok(docEdges.length === 2, 'each document is a value edge on the counterpart (projects into the dossier)');
  ok(docEdges.some((e) => /INV-1042\.pdf/.test(e.value ?? '') && /invoice/.test(e.value ?? '')), 'the invoice document surfaces its filename + kind', docEdges.map((e) => e.value).join(' | '));
  ok(docEdges.some((e) => /\(held\)/.test(e.value ?? '') && !/passport/.test(e.value ?? '')), 'the SENSITIVE id is "held" — its raw filename (PII) is NOT surfaced', docEdges.map((e) => e.value).join(' | '));
  ok(edges.some((e) => e.predicate === 'open_amount' && /from INV-1042\.pdf/.test(e.value ?? '') && e.confidence >= 0.8),
    'the invoice MONEY projects onto the counterpart as a high-confidence fact (the real source)', preds.join(','));
  ok(edges.some((e) => e.predicate === 'deadline' && /from INV-1042\.pdf/.test(e.value ?? '')), 'the invoice DUE DATE projects as a deadline fact');
  ok(!edges.some((e) => e.predicate === 'open_amount' && /passport/.test(e.value ?? '')), 'the ID never projects money (sensitive, unparsed)');

  // consent-held → nothing ingested
  const r2 = await ingestAttachments({
    threads: [{ threadId: 't1', messageIds: ['m1'], counterpartEmail: 'cp@x.co' }],
    source, parser, records: { createRecord: async () => ({ id: 'x' }) }, graph: { addEdge: async () => ({ id: 'e' }) },
    resolver, ownerPrincipalId: 'o', consentOk: () => false,
  });
  ok(r2.documents === 0, 'a consent-held message ingests nothing (sensitive sender gate)');

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
