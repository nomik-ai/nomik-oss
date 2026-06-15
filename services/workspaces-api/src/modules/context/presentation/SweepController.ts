// 🔴 PRESENTATION LAYER — B0 Context Genesis: the sweep SSE seam (CONTEXT-GENESIS §3 / §8.3).
//
// Streams the onboarding sweep's progress to the owner as Server-Sent Events — the "living map"
// that fills in seconds and deepens in the background. Owner-gated + workspace-scoped (the binding
// + vault reads ride the request's FORCE-RLS GUC). The job itself is read-only and abortable: a
// disconnected client aborts the sweep so it stops burning Gmail quota. Same SSE shape as
// CostController.getStream (event: <type>\ndata: <json>).

import { Response } from 'express';
import { ApiResponse, Database, type AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import { RunSweepJob, type SweepOptions } from '../application/RunSweepJob';
import type { SweepEvent, SweepSummary } from '../domain/sweep';
import { createGmailConnectorSource } from '../infrastructure/GmailConnectorSource';
import { GenesisGraphPersistence } from '../application/GenesisGraphPersistence';
import { autoNameContexts } from '../application/AutoNameContexts';
import { DeepSeekContextNamer } from '../infrastructure/DeepSeekContextNamer';
import { SeedContextObjectTypes } from '../application/SeedContextObjectTypes';
import { comprehendMailbox, salienceFromSenders } from '../application/ComprehendMailbox';
import { ingestAttachments } from '../application/IngestAttachments';
import { parseDocumentText } from '../infrastructure/parseDocument';
import { parseAddr } from '../domain/mail';
import { typeDomains } from '../application/TypeDomains';
import { enrichCompanies } from '../application/EnrichCompanies';
import { DeepSeekCompanyEnricher } from '../infrastructure/DeepSeekCompanyEnricher';
import { moneyRollup } from '../application/NeedsSnapshot';
import { threadsFromMetas } from '../application/threadMetas';
import { PostgresNeedsSnapshotStore } from '../infrastructure/PostgresNeedsSnapshotStore';
import { PostgresDomainTypeStore } from '../infrastructure/PostgresDomainTypeStore';
import { DeepSeekDomainTyper } from '../infrastructure/DeepSeekDomainTyper';
import { PostgresGraphStore } from '../infrastructure/PostgresGraphStore';
import { PostgresContextRepository } from '../infrastructure/PostgresContextRepository';
import { applyRelationOverrides, relationOverrideMap } from '../domain/relationOverride';
import { PostgresRecordsRepository } from '../../records/infrastructure/PostgresRecordsRepository';
import { DeepSeekComprehender } from '../infrastructure/DeepSeekComprehender';
import { DeepSeekVerifier } from '../infrastructure/DeepSeekVerifier';
import { DeepSeekRelationshipSynthesizer } from '../infrastructure/DeepSeekRelationshipSynthesizer';
import { PostgresComprehensionStore } from '../infrastructure/PostgresComprehensionStore';
import { PostgresDistilledBodyStore } from '../infrastructure/PostgresDistilledBodyStore';
import { postgresEntityResolver } from '../infrastructure/PostgresEntityResolver';
import { PostgresHouseholdStore } from '../infrastructure/PostgresHouseholdStore';

const HEARTBEAT_MS = 12_000;

export class SweepController {
  constructor(private readonly db: Database, private readonly logger: Logger) {}

  // GET /v1/workspaces/:id/context/sweep?window=90d&allowSensitive=
  async sweep(req: AuthzRequest, res: Response): Promise<void> {
    const workspaceId = req.ctx?.workspaceId ?? String(req.params.id);
    const q = req.query as Record<string, unknown>;
    const window = typeof q.window === 'string' && q.window ? q.window : '90d';
    const allowSensitive = q.allowSensitive === 'true' || q.allowSensitive === '1';

    // Resolve the active google_workspace binding under the request's RLS GUC, then build the
    // read-only Gmail source. Any failure here is reported as JSON BEFORE the stream opens.
    let source;
    try {
      const r = await this.db.query<{ id: string }>(
        `SELECT id FROM workspace.connector_binding
          WHERE kind = 'google_workspace' AND status = 'active'
            AND workspace_id = current_setting('app.current_workspace', true)::uuid
          ORDER BY created_at DESC LIMIT 1`,
      );
      if (!r.rows[0]) {
        res.status(409).json(ApiResponse.problemDetails('no-google-binding', 'Conflict', 409,
          'connect a Google Workspace account before running the context sweep', req.path));
        return;
      }
      source = await createGmailConnectorSource(this.db, workspaceId, r.rows[0].id, this.logger);
    } catch (err) {
      this.logger.error?.('context.sweep.source_error', { error: (err as Error)?.message });
      res.status(502).json(ApiResponse.problemDetails('sweep-source-unavailable', 'Bad Gateway', 502,
        'could not open the Google Workspace connection for the sweep', req.path));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    const controller = new AbortController();
    const heartbeat = setInterval(() => { if (!controller.signal.aborted) res.write(': hb\n\n'); }, HEARTBEAT_MS);
    req.on('close', () => { controller.abort(); clearInterval(heartbeat); });
    const send = (e: SweepEvent): void => { if (!controller.signal.aborted) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); };

    // The owner's relation-role CORRECTIONS (mig 244) — fetched once, folded into the senders in BOTH the
    // persist path (→ the relation_role edge the agent projects from) and the frontier/needs path (→ the
    // value-weighting), so a corrected "customer" is treated as one system-wide, not just in the cockpit.
    const relationOverrides = relationOverrideMap(
      await this.db.runInWorkspace({ workspaceId }, () => new PostgresContextRepository(this.db, this.logger).listRelationOverrides()),
    );

    // Persist the resolved graph (spec §6 "Born") as soon as the FIRST window completes — not after the
    // background widen — so a client that leaves after the reveal still has its map saved. The save
    // outcome is an explicit `saved` event: ok refetches the read surfaces; failure shows a retry
    // instead of a silent empty map. The job emits its own terminal `done` when the widen finishes.
    const persistFirstWindow = async (s: SweepSummary): Promise<void> => {
      try {
        applyRelationOverrides(s.senders, relationOverrides); // the persisted relation_role edge honors the owner
        const records = new PostgresRecordsRepository(this.db, this.logger);
        const persistor = new GenesisGraphPersistence(
          records, new PostgresGraphStore(this.db, this.logger), new PostgresContextRepository(this.db, this.logger),
          new SeedContextObjectTypes(records, this.logger), this.logger,
        );
        const persisted = await this.db.runInWorkspace({ workspaceId }, () => persistor.persist({
          senders: s.senders, metas: s.metas, myEmail: s.email, myName: s.myName, ownerPrincipalId: req.principal?.id ?? null,
        }));
        send({ type: 'saved', ms: 0, ok: true, ...persisted });
      } catch (e) {
        this.logger.error?.('context.sweep.persist_failed', { error: (e as Error)?.message });
        send({ type: 'saved', ms: 0, ok: false, message: 'could not save your map' });
      }
    };

    // Capture the bodies the STAGED deep-read already reads (consent-gated — sensitive threads are held)
    // so the frontier pass comprehends them WITHOUT a second fetch and WITHOUT bypassing consent.
    // Transient: turned into facts, never warehoused (§7.2).
    const captured = new Map<string, string>();

    // The frontier read — runs right after the deep-read (BEFORE the slow widen) so a VALUABLE result is
    // alive in seconds: comprehend the distilled few (top ball-on-you threads) from the captured bodies,
    // project money/deadline/commitment facts onto their entities, and STREAM the ranked needs-you +
    // gone-cold lists so the cockpit fills both straight from the sweep's own work. Then type each sender's
    // domain once (cached, the path off the word dictionaries). Graceful: no key / no bodies → 0.
    const enrich = async (summary: SweepSummary): Promise<void> => {
      if (controller.signal.aborted) return;
      try {
        applyRelationOverrides(summary.senders, relationOverrides); // salience/needs-ranking honor the owner
        const { threads, idsByThread } = threadsFromMetas(summary.metas);
        // The frontier read needs the DISTILLED threads' bodies. The deep-read captured per-sender-newest,
        // which rarely covers a given thread's newest message — so fall back to a BOUNDED, consent-gated
        // on-demand fetch (the distilled few only: top-N × the newest message). The consent gate mirrors the
        // deep-read's: a personal/sensitive external sender is held unless re-consented (allowSensitive).
        const senderSens = new Map(summary.senders.flatMap((s) =>
          (s.emails?.length ? s.emails : [s.email]).map((e) => [e.toLowerCase(), s.sensitivity] as const)));
        const fromById = new Map<string, string>();
        for (const m of summary.metas) { const f = parseAddr(m.headers?.from || '').email; if (f) fromById.set(m.id, f); }
        const consentOk = (id: string): boolean => {
          const e = fromById.get(id); const sens = e ? senderSens.get(e) : undefined;
          return allowSensitive || (sens !== 'personal' && sens !== 'sensitive');
        };
        const getBody = async (id: string): Promise<string> => {
          const cached = captured.get(id);
          if (cached !== undefined) return cached;          // already read by the consent-gated deep-read
          if (!consentOk(id)) return '';                    // sensitive/personal external sender → held
          try { return await source.getBody(id); } catch { return ''; }
        };
        const householdEmails = await this.db.runInWorkspace({ workspaceId }, () => new PostgresHouseholdStore(this.db, this.logger).list());
        const out = await this.db.runInWorkspace({ workspaceId }, () => comprehendMailbox({
          threads, idsByThread, owner: summary.email.toLowerCase(), ownerName: summary.myName, householdEmails, ownerPrincipalId: req.principal?.id ?? null,
          now: Date.now(), getBody, salienceOf: salienceFromSenders(summary.senders),
          comprehender: DeepSeekComprehender.fromEnv(this.logger),
          verifier: DeepSeekVerifier.fromEnv(this.logger),
          relationshipSynthesizer: DeepSeekRelationshipSynthesizer.fromEnv(this.logger),
          distilledStore: new PostgresDistilledBodyStore(this.db, this.logger),
          store: new PostgresComprehensionStore(this.db, this.logger),
          graph: new PostgresGraphStore(this.db, this.logger),
          resolver: postgresEntityResolver(this.db),
          topN: 6,
        }));
        send({ type: 'comprehended', ms: 0, comprehended: out.comprehended, fresh: out.fresh,
          needsYou: out.needsYou.slice(0, 12), waitingOnThem: out.waitingOnThem.slice(0, 15) });
        // Persist the ranked list + money rollup as a read-cache → instant durable load on every open.
        await new PostgresNeedsSnapshotStore(this.db, this.logger).save({
          needsYou: out.needsYou.slice(0, 25), waitingOnThem: out.waitingOnThem.slice(0, 25),
          money: moneyRollup(summary.senders, out), comprehended: out.comprehended, ts: Date.now(),
          relationships: out.relationships, // H — the cross-thread per-counterpart digests
        });
        // G — ingest the distilled few's ATTACHMENTS into first-class `document` nodes (the REAL money/
        // deadline source — an invoice PDF, not a subject guess). Bounded + consent-gated (same gate as the
        // body read); bytes are transient, never warehoused; a sensitive doc (an ID) is recorded, not parsed.
        try {
          const attThreads = out.needsYou.filter((n) => n.comprehension).slice(0, 6)
            .map((n) => ({ threadId: n.threadId, messageIds: idsByThread.get(n.threadId) ?? [], counterpartEmail: n.counterpartEmail }));
          await this.db.runInWorkspace({ workspaceId }, () => ingestAttachments({
            threads: attThreads, source, parser: { parse: parseDocumentText },
            records: new PostgresRecordsRepository(this.db, this.logger),
            graph: new PostgresGraphStore(this.db, this.logger), resolver: postgresEntityResolver(this.db),
            ownerPrincipalId: req.principal?.id ?? null, consentOk, maxDocs: 24, logger: this.logger,
          }));
        } catch (e) { this.logger.error?.('context.sweep.attachments_failed', { error: (e as Error)?.message }); }
      } catch (e) {
        this.logger.error?.('context.sweep.comprehend_failed', { error: (e as Error)?.message });
      }
      try {
        const inputs = [...new Set(summary.senders.map((s) => s.domain).filter(Boolean))].map((domain) => ({ domain }));
        await this.db.runInWorkspace({ workspaceId }, async () => {
          const store = new PostgresDomainTypeStore(this.db, this.logger);
          const resolved = await typeDomains({ store, typer: DeepSeekDomainTyper.fromEnv(this.logger), inputs, maxModelCalls: 12 });
          // D — enrich the org domains once (who they are + what they are TO you), cached + reused.
          const candidates = inputs.map((i) => ({ domain: i.domain, type: resolved.get(i.domain.toLowerCase())?.type ?? 'unknown' }));
          await enrichCompanies({ store, enricher: DeepSeekCompanyEnricher.fromEnv(this.logger), candidates, maxCalls: 10 });
        });
      } catch (e) {
        this.logger.error?.('context.sweep.domain_typing_failed', { error: (e as Error)?.message });
      }
      // AUTO-NAME the freshly-born contexts in the person's own words + a who's-who sentence (the few; only
      // the un-summarized ones, so steady-state cost is just the new). Runs BEFORE the terminal `done`, so the
      // cockpit's reveal already shows real titles + descriptions instead of domain slugs / topic-word soup.
      try {
        const named = await this.db.runInWorkspace({ workspaceId }, () =>
          autoNameContexts(new PostgresContextRepository(this.db, this.logger), DeepSeekContextNamer.fromEnv(this.logger), { onlyUnnamed: true }));
        if (named > 0) send({ type: 'saved', ms: 0, ok: true, named });
      } catch (e) {
        this.logger.error?.('context.sweep.name_failed', { error: (e as Error)?.message });
      }
    };

    const opts: SweepOptions = {
      window, allowSensitive, widen: window === 'all' ? [] : ['1y', 'all'],
      onFirstWindow: persistFirstWindow, onBody: (id, body) => { captured.set(id, body); }, onDeepRead: enrich,
    };
    try {
      await new RunSweepJob(this.logger).run(source, send, opts, controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) send({ type: 'error', ms: 0, message: String((err as Error)?.message || err) });
    }
    clearInterval(heartbeat);
    res.end();
  }
}
