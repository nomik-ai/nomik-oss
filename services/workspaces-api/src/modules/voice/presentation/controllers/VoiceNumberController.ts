// 🔴 PRESENTATION LAYER — WS5 voice PR1: voice number lifecycle.
//
//   POST   /v1/voice/numbers           provision (inbound + per-ws outbound trunk)
//   GET    /v1/voice/numbers           list active
//   GET    /v1/voice/numbers/:id       one
//   POST   /v1/voice/numbers/:id/release
//
// Workspace is resolved from req.ctx.workspaceId (the X-Workspace-Id
// workspaceContext middleware), NOT principal.workspaceIds[0]. principalId for
// app.current_principal comes from req.principal.id (the Ctx type carries only
// workspaceId — see @nomik/platform authz/index.ts). All DB work runs inside
// db.runInWorkspace({ workspaceId, principalId }, fn) — fn takes no client arg;
// db.query() binds to the GUC-scoped client (AsyncLocalStorage).
//
// Per-workspace OUTBOUND trunk at provision time (§2.9 / D-VOICE-10): native
// LiveKit numbers are inbound-only, so outbound needs a carrier termination
// address. PR1 reads it from config (LIVEKIT_OUTBOUND_SIP_ADDRESS) — NOT
// hardcoded; PR3 pulls it from the connector binding.

import type { Response } from 'express';
import { z } from 'zod';
import { ApiResponse, IDENTITY_ERROR_CODES, type AuthzRequest, type Database } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';
import type { SipClient } from 'livekit-server-sdk';
import { liveEnv } from '../../../../infrastructure/config/environment';
import type { VoiceNumberRepository } from '../../domain/VoiceNumberRepository';
import { InboundRoutingConflictError } from '../../domain/VoiceNumberRepository';
import { PostgresVoiceNumberRepository } from '../../infrastructure/persistence/VoiceNumberRepository';

const provisionSchema = z.object({
  e164: z.string().regex(/^\+\d{10,15}$/),
  label: z.string().optional(),
  default_agent_id: z.string().uuid().optional(),
  connector_binding_id: z.string().uuid(),
});

// PATCH body: both fields optional; `default_agent_id: null` clears the agent.
// At least one field must be present (else the request is a no-op).
const updateSchema = z
  .object({
    label: z.string().optional(),
    default_agent_id: z.string().uuid().nullable().optional(),
  })
  .refine((v) => v.label !== undefined || v.default_agent_id !== undefined, {
    message: 'at least one of label, default_agent_id is required',
  });

export class VoiceNumberController {
  private readonly repo: VoiceNumberRepository;

  constructor(private readonly deps: { db: Database; sipClient: SipClient }) {
    this.repo = new PostgresVoiceNumberRepository(deps.db);
  }

  provision = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId, IDENTITY_ERROR_CODES.AUTH_REQUIRED));
      return;
    }
    const parsed = provisionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json(ApiResponse.validationProblem(parsed.error.message, req.path, [], requestId));
      return;
    }
    const body = parsed.data;
    const workspaceId = req.ctx.workspaceId;
    const principalId = req.principal.id;

    // V-06: refuse to provision an e164 already routed to a DIFFERENT workspace
    // BEFORE creating any carrier trunks (avoids orphaned trunks). The routing
    // table is non-RLS, so this resolves context-free. The guarded upsert below is
    // the atomic, TOCTOU-proof backstop; this is the clean early-out.
    const existingRoute = await this.repo.resolveInboundRouting(body.e164);
    if (existingRoute && existingRoute.workspace_id !== workspaceId) {
      res.status(409).json(ApiResponse.problemDetails('voice-number-in-use', 'Number In Use', 409,
        'This phone number is already provisioned in another workspace.', req.path, { requestId }));
      return;
    }

    // 1. Inbound trunk for this number.
    const inboundTrunk = await this.deps.sipClient.createSipInboundTrunk(
      `nomik-${workspaceId}-inbound`,
      [body.e164],
    );

    // 2. Per-workspace OUTBOUND carrier trunk (D-VOICE-2/10). The address is a
    //    carrier SIP termination URI — read from config, never hardcoded. If
    //    unset (dev), skip outbound provisioning; outbound calls then 422 with
    //    VOICE_NO_OUTBOUND_TRUNK until the carrier address is configured.
    const outboundAddress = liveEnv.livekitOutboundSipAddress();
    let outboundTrunkId: string | null = null;
    if (outboundAddress) {
      const outboundTrunk = await this.deps.sipClient.createSipOutboundTrunk(
        `nomik-${workspaceId}-outbound`,
        outboundAddress,
        [body.e164],
      );
      outboundTrunkId = outboundTrunk.sipTrunkId;
    }

    let row;
    let insertedId: string | undefined;
    try {
      row = await this.deps.db.runInWorkspace({ workspaceId, principalId }, async () => {
        const inserted = await this.repo.insert({
          workspaceId,
          connectorBindingId: body.connector_binding_id,
          e164: body.e164,
          label: body.label,
          defaultAgentId: body.default_agent_id,
          provider: 'livekit',
          externalId: inboundTrunk.sipTrunkId,
          outboundTrunkId,
        });
        insertedId = inserted.id;
        // D-VOICE-31: mirror the WhatsApp precedent — populate the non-RLS
        // inbound routing index so the project-level LiveKit webhook can resolve
        // this e164 → workspace + agent with NO workspace context bound.
        await this.repo.upsertInboundRouting({
          e164: inserted.e164,
          workspaceId,
          defaultAgentId: inserted.default_agent_id,
          voiceNumberId: inserted.id,
        });
        return inserted;
      });
    } catch (e) {
      // The e164 is unavailable: either it's routed to ANOTHER workspace and the
      // guarded upsert refused to steal it (InboundRoutingConflictError — TOCTOU
      // race past the pre-check), or it's already provisioned in THIS workspace
      // (voice_number UNIQUE(workspace_id, e164) → 23505). Both are a 409, not a 500.
      const isConflict = e instanceof InboundRoutingConflictError || (e as { code?: string })?.code === '23505';
      if (isConflict) {
        // Don't leak the SIP trunks (and, in non-transactional runInWorkspace mode,
        // the already-committed voice_number row) created before the conflict
        // surfaced. Best-effort — never let teardown failure mask the 409.
        try {
          await this.deps.sipClient.deleteSipTrunk(inboundTrunk.sipTrunkId);
          if (outboundTrunkId) await this.deps.sipClient.deleteSipTrunk(outboundTrunkId);
        } catch { /* trunk may already be gone */ }
        if (insertedId) {
          try {
            const orphanId = insertedId;
            await this.deps.db.runInWorkspace({ workspaceId, principalId }, () => this.repo.hardDeleteById(orphanId));
          } catch { /* orphan cleanup is best-effort */ }
        }
        res.status(409).json(ApiResponse.problemDetails('voice-number-in-use', 'Number In Use', 409,
          'This phone number is already provisioned.', req.path, { requestId }));
        return;
      }
      throw e;
    }

    res.status(201).json(ApiResponse.success(row, requestId));
  };

  list = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId, IDENTITY_ERROR_CODES.AUTH_REQUIRED));
      return;
    }
    const workspaceId = req.ctx.workspaceId;
    const rows = await this.deps.db.runInWorkspace(
      { workspaceId, principalId: req.principal.id },
      async () => this.repo.listActive(workspaceId),
    );
    res.status(200).json(ApiResponse.success(rows, requestId));
  };

  get = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId, IDENTITY_ERROR_CODES.AUTH_REQUIRED));
      return;
    }
    const workspaceId = req.ctx.workspaceId;
    const row = await this.deps.db.runInWorkspace(
      { workspaceId, principalId: req.principal.id },
      async () => this.repo.findById(req.params.id),
    );
    if (!row) {
      res.status(404).json(ApiResponse.notFoundProblem('voice_number', req.params.id, req.path, requestId));
      return;
    }
    res.status(200).json(ApiResponse.success(row, requestId));
  };

  update = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId, IDENTITY_ERROR_CODES.AUTH_REQUIRED));
      return;
    }
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json(ApiResponse.validationProblem(parsed.error.message, req.path, [], requestId));
      return;
    }
    const body = parsed.data;
    const workspaceId = req.ctx.workspaceId;
    const principalId = req.principal.id;
    const id = req.params.id;

    const row = await this.deps.db.runInWorkspace({ workspaceId, principalId }, async () => {
      const updated = await this.repo.update(id, {
        label: body.label,
        // distinguish "set to <uuid>" from "clear" (null) from "leave alone" (undefined)
        defaultAgentId: body.default_agent_id === undefined ? undefined : body.default_agent_id,
        clearDefaultAgent: body.default_agent_id === null,
      });
      // Keep the non-RLS routing index in sync when the default agent changes
      // (D-VOICE-31) — the webhook reads default_agent_id from there.
      if (updated && body.default_agent_id !== undefined) {
        await this.repo.updateInboundRoutingAgent(updated.id, updated.default_agent_id);
      }
      return updated;
    });

    if (!row) {
      res.status(404).json(ApiResponse.notFoundProblem('voice_number', id, req.path, requestId));
      return;
    }
    res.status(200).json(ApiResponse.success(row, requestId));
  };

  release = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId, IDENTITY_ERROR_CODES.AUTH_REQUIRED));
      return;
    }
    const workspaceId = req.ctx.workspaceId;
    const principalId = req.principal.id;

    const row = await this.deps.db.runInWorkspace({ workspaceId, principalId }, async () =>
      this.repo.findById(req.params.id),
    );
    if (!row) {
      res.status(404).json(ApiResponse.notFoundProblem('voice_number', req.params.id, req.path, requestId));
      return;
    }

    // Best-effort SIP trunk teardown; the row is marked released regardless.
    try {
      if (row.external_id) await this.deps.sipClient.deleteSipTrunk(row.external_id);
      if (row.outbound_trunk_id) await this.deps.sipClient.deleteSipTrunk(row.outbound_trunk_id);
    } catch {
      // Trunk may already be gone; do not block the release.
    }

    await this.deps.db.runInWorkspace({ workspaceId, principalId }, async () => {
      await this.repo.markReleased(req.params.id);
      // D-VOICE-31: drop the non-RLS routing entry so a released number stops
      // resolving on the inbound webhook (the voice_number row stays for audit).
      await this.repo.deleteInboundRouting(req.params.id);
    });
    res.status(204).end();
  };
}
