// 🔴 PRESENTATION LAYER - WS7 §2.6 (D44/D46/D47) — Oracle's member-context tools.
//
// 4 endpoints implementing the Oracle's member-context duty:
//   GET    /v1/workspaces/:id/members/:principalId/context           (assemble view)
//   POST   /v1/workspaces/:id/members/:principalId/context/model     (Nomik writes model-of-you)
//   POST   /v1/workspaces/:id/members/:principalId/context/starter   (D46 invited-member starter)
//   POST   /v1/workspaces/:id/members/:principalId/context/nudge     (D44 opt-in nudge)
//
// Capability gating (the registry projects these to Nomik MCP tools — the
// HTTP path is the same one the Oracle's tools hit S2S):
//   - get_own  : member-role, allowed for any member on their own context
//   - get_other: owner-role + audited
//   - update_model, assemble_starter, nudge: oracle-actor only
//
// The route layer (workspaceRoutes.ts) handles the role gate via requireRole.
// This controller carries the OWN-VS-OTHER distinction (compare `principalId`
// param to `req.principal.id`) and the D44 opt-in floor (refuse nudge if the
// member hasn't opted in via context_prefs.nudges_opt_in).

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import type { MembershipRepository } from '../../domain/repositories/MembershipRepository';
import type { MemberContextModelRepository } from '../../domain/repositories/MemberContextModelRepository';

export class MemberContextEngineController {
  constructor(
    private readonly members: MembershipRepository,
    private readonly models: MemberContextModelRepository,
    private readonly logger: Logger
  ) {}

  /** GET /workspaces/:id/members/me/context — self-read alias.
   *  Capability registry: `member_context.get_own` (member-role, projects to UI).
   *  Delegates to the same assembler that backs the by-id route — the only
   *  difference is the principalId comes from the authenticated caller, not
   *  the path (so there's no way to spoof another member via path tampering). */
  async getMyContext(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    const callerPrincipalId = req.principal?.id;
    if (!workspaceId || !callerPrincipalId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    try {
      const prefs = await this.members.getContextPrefs(workspaceId, callerPrincipalId);
      if (prefs === null) {
        res.status(404).json(ApiResponse.notFoundProblem('Member', callerPrincipalId, req.path, requestId));
        return;
      }
      const current = await this.models.getCurrent(workspaceId, callerPrincipalId);
      const versions = await this.models.listVersions(workspaceId, callerPrincipalId, 10);
      // gaps/12 A1 — the once-only arrival guard rides the assembled view: the FE shows the
      // D46 starter-context card while this is null, and never again after the stamp.
      const onboardedAt = await this.members.getOnboardedAt(workspaceId, callerPrincipalId);
      res.status(200).json(ApiResponse.success({
        principal_id: callerPrincipalId,
        is_own: true,
        context_prefs: prefs,
        current_model: current,
        recent_versions: versions,
        onboarded_at: onboardedAt ?? null
      }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to assemble own member context', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to assemble member context', req.path, requestId));
    }
  }

  /** GET /workspaces/:id/members/:principalId/context — assemble view.
   *  Reading own context: any member. Reading another member's context:
   *  owner-role (the route enforces; this controller is also defensive). */
  async getContext(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const callerPrincipalId = req.principal?.id;
      const targetPrincipalId = req.params.principalId;
      if (!workspaceId || !callerPrincipalId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const isOwn = callerPrincipalId === targetPrincipalId;

      // Compose the view: prefs (D45) + current model-of-you (D44) + a
      // versioned history (D47 glass-box). The Oracle's curation engine
      // composes the live "what needs you / where you left off" slice
      // upstream — that's runtime/conversations data, fetched separately
      // by the UI when it renders. This endpoint surfaces the DURABLE layer.
      const prefs = await this.members.getContextPrefs(workspaceId, targetPrincipalId);
      if (prefs === null) {
        res.status(404).json(ApiResponse.notFoundProblem('Member', targetPrincipalId, req.path, requestId));
        return;
      }
      const current = await this.models.getCurrent(workspaceId, targetPrincipalId);
      const versions = await this.models.listVersions(workspaceId, targetPrincipalId, 10);

      // Audit reading of another member's context per §5 governance floor.
      if (!isOwn) {
        this.logger.warn('member_context.get_other (audited)', {
          requestId, workspaceId,
          callerPrincipalId, targetPrincipalId
        });
      }

      res.status(200).json(ApiResponse.success({
        principal_id: targetPrincipalId,
        is_own: isOwn,
        context_prefs: prefs,
        current_model: current,
        recent_versions: versions
      }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to assemble member context', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to assemble member context', req.path, requestId));
    }
  }

  /** POST /workspaces/:id/members/:principalId/context/model — Nomik appends a
   *  new model-of-you version with a `reason` (glass-box). Member can write
   *  to their own (self-retune); a Nomik actor writes to any member in the
   *  workspace under the `member_context.update_model` capability. */
  async updateModel(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const targetPrincipalId = req.params.principalId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const model = req.body?.model;
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
      const author = typeof req.body?.author === 'string' ? req.body.author : 'oracle';
      if (!model || typeof model !== 'object') {
        res.status(422).json(ApiResponse.validationProblem('`model` is required (object)', req.path,
          [{ field: 'model', message: 'must be a non-null object', code: 'REQUIRED' }], requestId));
        return;
      }
      if (!reason) {
        res.status(422).json(ApiResponse.validationProblem('`reason` is required (glass-box)', req.path,
          [{ field: 'reason', message: 'reason for the inference is required (D47 glass-box)', code: 'REQUIRED' }], requestId));
        return;
      }

      const row = await this.models.append({
        workspaceId, principalId: targetPrincipalId, model, reason, author
      });

      // Audit every write per §5 — every Oracle inference about a member is
      // explainable + auditable.
      this.logger.info('member_context.update_model', {
        requestId, workspaceId, principalId: targetPrincipalId,
        modelId: row.id, version: row.version, author
      });

      res.status(200).json(ApiResponse.success({ model: row }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to update member-context model', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to update model', req.path, requestId));
    }
  }

  /** POST /workspaces/:id/members/:principalId/context/starter — D46 invited-
   *  member starter context. Composes a first model-of-you row from squad +
   *  role data (the Oracle's glance at an arriving member: "you're on the
   *  Platform squad, your role is …"). Called by WS-WEB on invite-accept. */
  async assembleStarter(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const targetPrincipalId = req.params.principalId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }

      // Pull the bare facts the Oracle would seed from: role + workspace
      // metadata. The rich slice (current tasks, threads, nudges) is composed
      // at render time by the UI from runtime/conversations data — this
      // endpoint only writes the DURABLE first row.
      const prefs = await this.members.getContextPrefs(workspaceId, targetPrincipalId);
      if (prefs === null) {
        res.status(404).json(ApiResponse.notFoundProblem('Member', targetPrincipalId, req.path, requestId));
        return;
      }

      const starterModel = {
        summary: 'Just joined this workspace. The Nomik will refine this model as it observes your work.',
        focus_areas: [] as string[],
        starter_seeded_at: new Date().toISOString(),
        workspace_id: workspaceId,
        // honor the member's prefs out of the gate (altitude/modality the
        // Nomik will respect; if they haven't opted into nudges, the seeded
        // row reflects that).
        respects_prefs: prefs
      };

      const row = await this.models.append({
        workspaceId, principalId: targetPrincipalId,
        model: starterModel,
        reason: 'D46 invited-member starter context seeded on invite-accept.',
        author: 'oracle'
      });

      this.logger.info('member_context.assemble_starter', {
        requestId, workspaceId, principalId: targetPrincipalId, modelId: row.id
      });

      res.status(200).json(ApiResponse.success({ model: row }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to assemble starter context', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to assemble starter', req.path, requestId));
    }
  }

  /** POST /workspaces/:id/members/:principalId/context/nudge — D44 opt-in
   *  focus nudge. REFUSES with 422 if the member hasn't opted in
   *  (`context_prefs.nudges_opt_in !== true`). The opt-in floor is structural:
   *  no Nomik code path can bypass it. */
  async nudge(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const targetPrincipalId = req.params.principalId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
      if (!reason) {
        res.status(422).json(ApiResponse.validationProblem('`reason` is required', req.path,
          [{ field: 'reason', message: 'nudge reason is required for audit', code: 'REQUIRED' }], requestId));
        return;
      }

      const prefs = await this.members.getContextPrefs(workspaceId, targetPrincipalId);
      if (prefs === null) {
        res.status(404).json(ApiResponse.notFoundProblem('Member', targetPrincipalId, req.path, requestId));
        return;
      }

      // D44 STRUCTURAL FLOOR — the member must have opted in to push nudges.
      // pull-by-default is the contract; nudge() refuses otherwise. Returns
      // 422 (semantic refusal, not auth failure) with a clear message.
      const optedIn = (prefs as Record<string, unknown>)?.nudges_opt_in === true;
      if (!optedIn) {
        res.status(422).json(ApiResponse.validationProblem(
          'Member has not opted into nudges (D44 floor)',
          req.path,
          [{ field: 'nudges_opt_in', message: 'set context_prefs.nudges_opt_in=true first', code: 'NOT_OPTED_IN' }],
          requestId
        ));
        return;
      }

      // The actual delivery (push notification, in-app focus card) is WS8's
      // territory — this endpoint records the nudge in the audit log + the
      // model timeline. WS8 reads the model_context_model audit trail to fan
      // out the surface.
      this.logger.info('member_context.nudge', {
        requestId, workspaceId, principalId: targetPrincipalId, reason
      });

      res.status(202).json(ApiResponse.success({
        nudged: true,
        principal_id: targetPrincipalId,
        reason,
        delivered_via: 'audit-only (WS8 surface lights up on consumption)'
      }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to nudge member', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to nudge member', req.path, requestId));
    }
  }
}
