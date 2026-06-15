// 🔵 APPLICATION LAYER — P3/G ingest the attachments of the DISTILLED few into first-class `document` nodes.
// The artifacts of a working life (invoices, contracts, statements) become graph records with EXTRACTED
// facts — the REAL, reliable source of the money + deadline layers (an invoice PDF, not a subject-word
// guess) and the true feed for ChaseOverdueInvoice. Pure orchestration over ports (hermetic):
//   · source   — list/fetch attachment bytes (Gmail). · parser — bytes→text (unpdf etc., infra).
//   · records  — create the `document` record. · graph/resolver — link the doc to its counterpart + project
//                its money/deadline facts onto that entity (the one web).
// Privacy floor (§7.2): the BYTES + full text are transient — only the extracted facts + a pointer
// (messageId/attachmentId) persist. A SENSITIVE doc (an ID) is recorded as existing but NEVER parsed/stored.

import type { Logger } from 'winston';
import { classifyDocument, extractDocFacts, documentSensitivity, isParseable, type AttachmentMeta } from '../domain/attachment';
import type { GraphWriter, EntityResolver } from './ComprehendMailbox';

export interface AttachmentSource {
  listAttachments(messageId: string): Promise<AttachmentMeta[]>;
  getAttachment(messageId: string, attachmentId: string): Promise<Uint8Array>;
}
export interface DocumentParser { parse(bytes: Uint8Array, mimeType: string): Promise<string>; }
export interface DocumentRecordsPort {
  createRecord(input: { objectType: string; fields: Record<string, unknown>; status?: string | null; ownerPrincipalId?: string | null; principalId?: string | null }): Promise<{ id: string }>;
}

/** One distilled thread to scan for attachments — its message ids + its resolved EXTERNAL counterpart. */
export interface AttachmentThread { threadId: string; messageIds: string[]; counterpartEmail?: string }

export interface IngestAttachmentsDeps {
  threads: AttachmentThread[];
  source: AttachmentSource;
  parser: DocumentParser;
  records: DocumentRecordsPort;
  graph: GraphWriter;
  resolver: EntityResolver;
  ownerPrincipalId: string | null;
  /** Consent gate — a personal/sensitive sender's attachments are held unless re-consented (mirrors the body gate). */
  consentOk?: (messageId: string) => boolean;
  maxDocs?: number; // bound the work (the distilled few only)
  logger?: Logger;
}

export interface IngestResult { documents: number; facts: number; }

export async function ingestAttachments(deps: IngestAttachmentsDeps): Promise<IngestResult> {
  const { threads, source, parser, records, graph, resolver, ownerPrincipalId, consentOk, maxDocs = 24, logger } = deps;
  let documents = 0;
  let facts = 0;

  for (const t of threads) {
    if (documents >= maxDocs) break;
    const recordId = t.counterpartEmail ? await resolver.byEmail(t.counterpartEmail.toLowerCase()) : null;
    for (const messageId of t.messageIds) {
      if (documents >= maxDocs) break;
      if (consentOk && !consentOk(messageId)) continue; // sensitive sender → held
      let attachments: AttachmentMeta[];
      try { attachments = await source.listAttachments(messageId); } catch { continue; }
      for (const a of attachments) {
        if (documents >= maxDocs) break;
        const kind = classifyDocument(a.filename, a.mimeType);
        const sensitivity = documentSensitivity(kind);
        // A SENSITIVE doc (an ID) is recorded as existing but NEVER fetched/parsed (owner-only, never warehoused).
        let amounts: string[] = [], dates: string[] = [], refs: string[] = [];
        if (sensitivity !== 'sensitive' && isParseable(a) && (!consentOk || consentOk(messageId))) {
          try { const facts0 = extractDocFacts(await parser.parse(await source.getAttachment(messageId, a.attachmentId), a.mimeType)); amounts = facts0.amounts; dates = facts0.dates; refs = facts0.refs; }
          catch (e) { logger?.warn?.('context.attachment.parse_failed', { messageId, error: (e as Error)?.message }); }
        }
        // The document RECORD — filename + kind + extracted facts + a POINTER (no bytes, no full text). The
        // durable artifact (the source for ChaseOverdueInvoice + audit); the dossier reads the value edge below.
        try {
          await records.createRecord({
            objectType: 'document',
            fields: { filename: a.filename, kind, mime_type: a.mimeType, size: a.size, amounts, dates, refs, sensitivity, message_id: messageId, attachment_id: a.attachmentId },
            status: 'active', ownerPrincipalId, principalId: ownerPrincipalId,
          });
        } catch (e) { logger?.warn?.('context.attachment.record_failed', { messageId, error: (e as Error)?.message }); continue; }
        documents += 1;

        // Project onto the counterpart entity (the one web): the doc itself + its money/deadline as the REAL,
        // higher-confidence source (an invoice PDF beats a subject-word guess). Proposed; the owner disposes.
        if (recordId) {
          const prov = { sphere: 'inbound' as const, trust: 'known' as const, messageId };
          // The document as a single-endpoint VALUE edge on the counterpart, so it PROJECTS into the
          // engagement dossier (an object-edge to the doc record would be DROPPED — the doc isn't a context
          // member, and project() requires both edge endpoints to be members). Privacy-aware: a SENSITIVE
          // doc surfaces only its kind + "(held)", never its raw filename (which can carry PII — a name or
          // number in the file name).
          const descriptor = sensitivity === 'sensitive' ? `${kind} (held)` : `${a.filename} · ${kind}`;
          try { await graph.addEdge({ subjectRecord: recordId, predicate: 'document', value: descriptor, provenance: prov, confidence: 0.7, status: 'proposed', principalId: ownerPrincipalId }); facts += 1; } catch { /* endpoint gone */ }
          if (sensitivity !== 'sensitive' && amounts[0]) {
            try { await graph.addEdge({ subjectRecord: recordId, predicate: 'open_amount', value: `${amounts[0]} · from ${a.filename}`, provenance: prov, confidence: 0.85, status: 'proposed', principalId: ownerPrincipalId }); facts += 1; } catch { /* */ }
          }
          if (sensitivity !== 'sensitive' && dates[0]) {
            try { await graph.addEdge({ subjectRecord: recordId, predicate: 'deadline', value: `${dates[0]} · from ${a.filename}`, provenance: prov, confidence: 0.7, status: 'proposed', principalId: ownerPrincipalId }); facts += 1; } catch { /* */ }
          }
        }
      }
    }
  }
  logger?.info?.('context.attachments.ingested', { documents, facts });
  return { documents, facts };
}
