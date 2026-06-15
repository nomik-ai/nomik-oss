// 🔴 PRESENTATION LAYER - per-workspace member context-prefs (D45).
//
// /v1/workspaces/:id/members/me/context-prefs — the member reads/writes their OWN
// per-workspace prefs. Owner-only by construction (the principal IS the caller —
// no `:principalId` param to spoof another member). Mirrors the §5 governance floor:
// the Oracle's model of a human serves ONLY that human; reading anyone else's prefs
// is forbidden by route shape (no get-by-principalId is exposed here).
//
// PUT body: a full ContextPrefs object (resolved-at-write semantics — no partial
// merge). Validated by @nomik/platform validateContextPrefs so the shape stays in
// lock-step with accounts-api context_default.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest, validateContextPrefs } from '@nomik/platform';
import type { Logger } from 'winston';
import type { MembershipRepository } from '../../domain/repositories/MembershipRepository';
import type { ActivationFunnelRepository } from '../../domain/repositories/ActivationFunnelRepository';
import type { MemberArrivalNotifier } from '../../application/services/MemberArrivalNotifier';

export class MemberContextController {
  constructor(
    private readonly members: MembershipRepository,
    private readonly arrival: MemberArrivalNotifier,
    private readonly funnel: ActivationFunnelRepository,
    private readonly logger: Logger
  ) {}

  async getMyPrefs(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const principalId = req.principal?.id;
      if (!workspaceId || !principalId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const prefs = await this.members.getContextPrefs(workspaceId, principalId);
      if (prefs === null) {
        res.status(404).json(ApiResponse.notFoundProblem('Member', principalId, req.path, requestId));
        return;
      }
      res.status(200).json(ApiResponse.success({ context_prefs: prefs }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to get member context_prefs', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get context prefs', req.path, requestId));
    }
  }

  // GDPR — member-level right-to-portability for this workspace. Returns the
  // caller's OWN membership row only (no others). Member-gated; self-scope by
  // route shape (no :principalId param).
  async exportMyMembership(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const principalId = req.principal?.id;
      if (!workspaceId || !principalId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const snapshot = await this.members.exportMyMembership(workspaceId, principalId);
      if (!snapshot) {
        res.status(404).json(ApiResponse.notFoundProblem('Member', principalId, req.path, requestId));
        return;
      }
      res.status(200).json(ApiResponse.success(snapshot, requestId));
    } catch (error: any) {
      this.logger.error('Failed to export member-self membership', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to export membership', req.path, requestId));
    }
  }

  // gaps/12 A1 — POST /workspaces/:id/members/me/onboarded. The member stamps THEMSELVES as
  // oriented (the FE starter-context card's dismiss / first-land call). Self-scope by route
  // shape — no :principalId to spoof, matching every surface in this controller. Idempotent:
  // a replay returns the original timestamp (repo COALESCE), so the card can never re-appear
  // and the moment never moves.
  async markMeOnboarded(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const principalId = req.principal?.id;
      if (!workspaceId || !principalId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const onboardedAt = await this.members.markOnboarded(workspaceId, principalId);
      if (onboardedAt === null) {
        res.status(404).json(ApiResponse.notFoundProblem('Member', principalId, req.path, requestId));
        return;
      }
      res.status(200).json(ApiResponse.success({ onboarded_at: onboardedAt }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to mark member onboarded', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to mark onboarded', req.path, requestId));
    }
  }

  // gaps/12 A2 — POST /workspaces/:id/onboarding/handoff. The setup wizard's exit reports what
  // it learned ({templateKind, goalSeeded}) and the notifier folds it into the Oracle's intake
  // as a CONTEXT UPDATE (kind: member_arrival_context — never a second greeting). The caller is
  // the owner finishing THEIR OWN wizard (self-scope by shape, like every surface here); the
  // publish is fail-soft, so this answers 202 whether or not the bus is up — the wizard's
  // fire-and-forget contract.
  async postOnboardingHandoff(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const principalId = req.principal?.id;
      if (!workspaceId || !principalId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const raw = (req.body ?? {}) as { templateKind?: unknown; description?: unknown; goalSeeded?: unknown };
      const errors: Array<{ field: string; message: string; code: string }> = [];
      if (raw.templateKind !== undefined && (typeof raw.templateKind !== 'string' || raw.templateKind.length > 200)) {
        errors.push({ field: 'templateKind', message: 'templateKind must be a string (≤ 200 chars)', code: 'INVALID' });
      }
      if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 500)) {
        errors.push({ field: 'description', message: 'description must be a string (≤ 500 chars)', code: 'INVALID' });
      }
      if (raw.goalSeeded !== undefined && typeof raw.goalSeeded !== 'boolean') {
        errors.push({ field: 'goalSeeded', message: 'goalSeeded must be a boolean', code: 'INVALID' });
      }
      if (errors.length > 0) {
        res.status(422).json(ApiResponse.validationProblem('Invalid handoff payload', req.path, errors, requestId));
        return;
      }
      await this.arrival.notifyHandoffContext({
        workspaceId,
        memberId: principalId,
        ...(raw.templateKind ? { template: raw.templateKind as string } : {}),
        ...(raw.description ? { description: raw.description as string } : {}),
        goalSeeded: raw.goalSeeded === true,
      });
      res.status(202).json(ApiResponse.success({ accepted: true }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to publish onboarding handoff', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to publish handoff', req.path, requestId));
    }
  }

  // gaps/12 A2 — GET /workspaces/:id/onboarding/funnel. The five PRODUCT-ONBOARDING §5
  // activation signals, computed live from the tables that already record them (no
  // double-write instrumentation to drift). Admin-gated: this is the operator's
  // "did onboarding work for this workspace" read, not a member surface.
  async getActivationFunnel(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const funnel = await this.funnel.snapshot(workspaceId);
      if (!funnel) {
        res.status(404).json(ApiResponse.notFoundProblem('Workspace', workspaceId, req.path, requestId));
        return;
      }
      res.status(200).json(ApiResponse.success(funnel, requestId));
    } catch (error: any) {
      this.logger.error('Failed to read activation funnel', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read activation funnel', req.path, requestId));
    }
  }

  async putMyPrefs(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const principalId = req.principal?.id;
      if (!workspaceId || !principalId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const raw = (req.body ?? {}) as { context_prefs?: unknown };
      if (!('context_prefs' in raw)) {
        res.status(422).json(
          ApiResponse.validationProblem('Body must include `context_prefs`', req.path,
            [{ field: 'context_prefs', message: 'context_prefs is required (object)', code: 'REQUIRED' }],
            requestId)
        );
        return;
      }
      const result = validateContextPrefs(raw.context_prefs);
      if (!result.ok) {
        res.status(422).json(
          ApiResponse.validationProblem('Invalid context_prefs payload', req.path, result.errors, requestId)
        );
        return;
      }
      const updated = await this.members.updateContextPrefs(workspaceId, principalId, result.value);
      if (updated === null) {
        res.status(404).json(ApiResponse.notFoundProblem('Member', principalId, req.path, requestId));
        return;
      }
      res.status(200).json(ApiResponse.success({ context_prefs: updated }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to set member context_prefs', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to set context prefs', req.path, requestId));
    }
  }
}
