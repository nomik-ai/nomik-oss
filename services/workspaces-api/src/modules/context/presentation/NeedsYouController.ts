// 🔴 PRESENTATION LAYER — B3 Context Genesis: the needs-you surface + the one gated win (G7).
//
//   GET  /v1/workspaces/:id/context/needs-you         — the ranked needs-you list (member-gated read)
//   POST /v1/workspaces/:id/context/needs-you/chase   — drive the one gated win (owner-gated)
//
// The chase is PROPOSED BY THE ENGAGEMENT AGENT (the Oracle drafted the reminder), so the gate holds it
// for exactly one human approval — never an auto-send. The human approves it later through the standing
// approvals path (D-AG-5 server-execute). Fail-closed: special-category egress is refused before the
// gate; a `deny` verdict refuses; there is no path that sends without the human.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { ApiResponse, type AuthzRequest, type Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type { NeedsYouUseCase } from '../application/NeedsYou';
import type { ChaseOverdueInvoiceUseCase } from '../application/ChaseOverdueInvoice';
import { comprehendMailbox, salienceFromSenders } from '../application/ComprehendMailbox';
import { threadsFromMetas } from '../application/threadMetas';
import { buildSenderGraph } from '../domain/SenderGraph';
import { PostgresNeedsSnapshotStore } from '../infrastructure/PostgresNeedsSnapshotStore';
import { createGmailConnectorSource } from '../infrastructure/GmailConnectorSource';
import { DeepSeekComprehender } from '../infrastructure/DeepSeekComprehender';
import { DeepSeekVerifier } from '../infrastructure/DeepSeekVerifier';
import { DeepSeekRelationshipSynthesizer } from '../infrastructure/DeepSeekRelationshipSynthesizer';
import { PostgresComprehensionStore } from '../infrastructure/PostgresComprehensionStore';
import { PostgresDistilledBodyStore } from '../infrastructure/PostgresDistilledBodyStore';
import { PostgresGraphStore } from '../infrastructure/PostgresGraphStore';
import { postgresEntityResolver } from '../infrastructure/PostgresEntityResolver';
import { PostgresHouseholdStore } from '../infrastructure/PostgresHouseholdStore';
import { PostgresContextRepository } from '../infrastructure/PostgresContextRepository';
import { applyRelationOverrides, relationOverrideMap } from '../domain/relationOverride';

// The engagement agent that drafts the reminder — a non-human principal so the gate HOLDS (a human
// caller would self-authorize and bypass the approval). The owner approves it afterward.
const ENGAGEMENT_AGENT_ID = 'genesis-engagement';

const InvoiceSchema = z.object({
  invoiceRecordId: z.string().min(1),
  invoiceRef: z.string().optional(),
  counterpartName: z.string().min(1),
  counterpartEmail: z.string().email(),
  amount: z.string().min(1),
  daysOverdue: z.number().int().nonnegative(),
  gmailBindingId: z.string().min(1),
  contextSensitivity: z.enum(['normal', 'financial', 'personal', 'sensitive']),
  actingScope: z.enum(['personal', 'workspace']).optional(),
  actingAccountEmail: z.string().optional(),
});
const ChaseBodySchema = z.object({ invoice: InvoiceSchema, ownerName: z.string().optional() });

export class NeedsYouController {
  constructor(
    private readonly needsYou: NeedsYouUseCase,
    private readonly chase: ChaseOverdueInvoiceUseCase,
    private readonly logger: Logger,
    private readonly db: Database,
  ) {}

  // GET /context/needs-you
  async list(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const view = await this.needsYou.list();
      res.status(200).json(ApiResponse.success(view, requestId));
    } catch (err) {
      this.logger.error?.('context.needs_you.list.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read the needs-you list', req.path, requestId));
    }
  }

  // POST /context/needs-you/chase  — the one gated win
  async chaseInvoice(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const parsed = ChaseBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(422).json(ApiResponse.validationProblem('invalid chase request', req.path, parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })), requestId));
        return;
      }
      const workspaceId = req.ctx?.workspaceId ?? String(req.params.id);
      const result = await this.chase.execute({
        workspaceId,
        agentPrincipalId: ENGAGEMENT_AGENT_ID,
        ownerName: parsed.data.ownerName ?? 'me',
        invoice: parsed.data.invoice,
      });
      // A blocked chase (special-category egress / gate deny) is a 200 with the reason — it's a normal
      // fail-closed outcome the UI explains, not a server error.
      res.status(200).json(ApiResponse.success(result, requestId));
    } catch (err) {
      this.logger.error?.('context.needs_you.chase.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to raise the chase', req.path, requestId));
    }
  }

  // GET /context/needs-you/snapshot — the read-cache the last sweep persisted (ranked needs-you + money
  // rollup). Instant + durable; member-gated. The cockpit/app loads this on open instead of re-running live.
  async snapshot(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const snap = await new PostgresNeedsSnapshotStore(this.db, this.logger).get();
      res.status(200).json(ApiResponse.success(snap ?? { needsYou: [], waitingOnThem: [], money: null, comprehended: 0, ts: 0 }, requestId));
    } catch (err) {
      this.logger.error?.('context.needs_you.snapshot.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read the needs-you snapshot', req.path, requestId));
    }
  }

  // GET /context/household — the owner-confirmed household addresses (own-side). Member-read.
  async listHousehold(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const emails = await new PostgresHouseholdStore(this.db, this.logger).list();
      res.status(200).json(ApiResponse.success({ emails }, requestId));
    } catch (err) {
      this.logger.error?.('context.household.list.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read the household list', req.path, requestId));
    }
  }

  // POST /context/household { email } — the owner blesses an address as own-side (so it's never the
  // counterpart). The correction for a spouse the structural ≥2-token rule misses. Owner-gated.
  async addHousehold(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const parsed = z.object({ email: z.string().email() }).safeParse(req.body);
      if (!parsed.success) { res.status(422).json(ApiResponse.validationProblem('a valid email is required', req.path, parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })), requestId)); return; }
      await new PostgresHouseholdStore(this.db, this.logger).add(parsed.data.email, req.principal.id);
      res.status(200).json(ApiResponse.success({ added: parsed.data.email.toLowerCase() }, requestId));
    } catch (err) {
      this.logger.error?.('context.household.add.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to add the household address', req.path, requestId));
    }
  }

  // DELETE /context/household/:email — remove a household address. Owner-gated.
  async removeHousehold(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      await new PostgresHouseholdStore(this.db, this.logger).remove(String(req.params.email || ''));
      res.status(200).json(ApiResponse.success({ removed: String(req.params.email || '').toLowerCase() }, requestId));
    } catch (err) {
      this.logger.error?.('context.household.remove.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to remove the household address', req.path, requestId));
    }
  }

  // GET /context/needs-you/live — the FRONTIER pass (P3): comprehend the distilled set (the few threads
  // where the ball is on the owner) and re-rank by what each is ABOUT, with a fresh generated summary.
  // The hinge: a cheap structural rank picks the few; only those few are body-read + comprehended.
  // Reads bodies under the §7.1 readonly grant; without it (or the DeepSeek key) it degrades gracefully
  // to the structural ranking (comprehended: 0) — honest emptiness, never a faked comprehension.
  async live(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const workspaceId = req.ctx?.workspaceId ?? String(req.params.id);
      const r = await this.db.query<{ id: string }>(
        `SELECT id FROM workspace.connector_binding WHERE kind = 'google_workspace' AND status = 'active'
           AND workspace_id = current_setting('app.current_workspace', true)::uuid ORDER BY created_at DESC LIMIT 1`);
      if (!r.rows[0]) {
        res.status(409).json(ApiResponse.problemDetails('no-google-binding', 'Conflict', 409, 'connect a Google account before comprehending needs-you', req.path));
        return;
      }
      const source = await createGmailConnectorSource(this.db, workspaceId, r.rows[0].id, this.logger);

      // Cheap tier — a LIGHT recent slice (quota-respecting: one page, ~250 recent messages). Enough to
      // surface the top ball-on-you threads; the frontier tier body-reads only the distilled few.
      const owner = (await source.getProfile()).emailAddress.toLowerCase();
      const page = await source.listMessageIds({ query: 'newer_than:30d', pageSize: 250 });
      const metas = await source.getMetadata(page.ids);
      const { threads, idsByThread } = threadsFromMetas(metas);
      const graph = buildSenderGraph(metas, owner);
      // The owner's relation-role corrections (mig 244) beat the structural derivation, so a corrected
      // customer gets the customer value-weight in salienceFromSenders → surfaces with the right priority.
      applyRelationOverrides(graph.senders, relationOverrideMap(await new PostgresContextRepository(this.db, this.logger).listRelationOverrides()));
      const householdEmails = await new PostgresHouseholdStore(this.db, this.logger).list();

      // The frontier pass — structural rank → distilled few → body-read → re-rank → project. The same
      // orchestrator the first-run sweep uses; here getBody re-fetches the few on demand (readonly grant).
      // Value-weight by relation role so a valuable dormant thread still surfaces (Q5). ownerName feeds the
      // own-side predicate + the prompt so the owner's spouse is never the counterpart.
      const result = await comprehendMailbox({
        threads, idsByThread, owner, ownerName: graph.myName, householdEmails, ownerPrincipalId: req.principal?.id ?? null, now: Date.now(),
        getBody: (id) => source.getBody(id), salienceOf: salienceFromSenders(graph.senders),
        comprehender: DeepSeekComprehender.fromEnv(this.logger),
        verifier: DeepSeekVerifier.fromEnv(this.logger),
        relationshipSynthesizer: DeepSeekRelationshipSynthesizer.fromEnv(this.logger),
        distilledStore: new PostgresDistilledBodyStore(this.db, this.logger), // H — read-once distilled cache
        store: new PostgresComprehensionStore(this.db, this.logger), // durable + cached across calls
        graph: new PostgresGraphStore(this.db, this.logger),
        resolver: postgresEntityResolver(this.db),
        topN: 8,
      });
      res.status(200).json(ApiResponse.success(result, requestId));
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      if (/quota|rate.?limit|429|userRateLimit/i.test(msg)) {
        res.status(429).json(ApiResponse.problemDetails('gmail-quota', 'Too Many Requests', 429, 'Gmail rate limit reached — wait a minute and try again.', req.path));
        return;
      }
      this.logger.error?.('context.needs_you.live.error', { error: msg });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to comprehend the needs-you set', req.path, requestId));
    }
  }
}
