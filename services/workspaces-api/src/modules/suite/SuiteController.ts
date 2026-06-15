// 🔴 PRESENTATION LAYER — the suite marketplace read (next-UX P6, SMB-SUITE-SPEC §5). GET
// /v1/modules/available runs the resolver SERVER-SIDE (the source of truth — a flag flip can't be
// bypassed client-side) and returns the catalog with each module's resolved state. Workspace-flat via
// X-Workspace-Id (entitlements are per-workspace); reuses the EXISTING EntitlementService (plan →
// entitlements) + the EXISTING edition() gate. OSS builds get an empty list (the suite is Cloud-only).

import { Response } from 'express';
import { ApiResponse, edition, Database, approvalExpiry, riskCategoryForActionKind, type AuthzRequest, type TypedAction } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';
import type { Logger } from 'winston';
import type { EntitlementService } from '@application/services/EntitlementService';
import { resolveAvailableModules, resolveModuleState, cheapestUnlockingPlan, MODULE_REGISTRY, type PlanLike } from './registry';
import type { FeatureFlagReader } from './FeatureFlagReader';
import type { ModuleConfigRepository } from './ModuleConfigRepository';
import { applyModuleInstall } from './applyModule';
import { ActionApprovalRepository } from '../approvals/ActionApprovalRepository';

export class SuiteController {
  constructor(
    private readonly entitlements: EntitlementService,
    private readonly flags: FeatureFlagReader,
    private readonly configs: ModuleConfigRepository,
    private readonly db: Database,
    private readonly logger: Logger,
  ) {}

  async getAvailableModules(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
    try {
      const { entitlements } = await this.entitlements.getEntitlements(workspaceId);
      const flags = await this.flags.getFlags(workspaceId); // per-workspace FLAG overrides (mig 220)
      const plans = (await this.entitlements.listPlans()) as unknown as PlanLike[]; // public catalog (upsell)
      const installed = await this.configs.getInstalled(workspaceId); // per-workspace INSTALL state (mig 221)
      const modules = resolveAvailableModules(entitlements.features as unknown as Record<string, unknown>, edition(), flags)
        .map((m) => ({
          ...m,
          // Name the plan a LOCKED module unlocks with — a concrete upsell ("Included in Pro").
          unlocksWith: m.state === 'locked' ? cheapestUnlockingPlan(plans, m.entitlementKey) : null,
          installed: installed.has(m.id),
        }));
      res.status(200).json(ApiResponse.success({ modules }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to list available modules', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list available modules', req.path, requestId));
    }
  }

  // POST /v1/modules/:id/install — activate a module for the workspace. Gated: the module must resolve to
  // ON (ramped ∧ entitled ∧ edition-ok ∧ flag) — you can't install what you're not entitled to.
  async installModule(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
    const moduleId = String(req.params.id);
    const module = MODULE_REGISTRY.find((m) => m.id === moduleId);
    if (!module) { res.status(404).json(ApiResponse.notFoundProblem('module', moduleId, req.path, requestId)); return; }
    try {
      const { entitlements } = await this.entitlements.getEntitlements(workspaceId);
      const flags = await this.flags.getFlags(workspaceId);
      const state = resolveModuleState(module, entitlements.features as unknown as Record<string, unknown>, edition(), flags);
      if (state !== 'on') { res.status(403).json(ApiResponse.forbiddenProblem(`${module.name} isn’t available for this workspace`, req.path, requestId)); return; }
      await applyModuleInstall(this.db, this.logger, this.configs, workspaceId, moduleId, req.principal?.id ?? null);
      res.status(200).json(ApiResponse.success({ installed: true, moduleId }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to install module', { error: error.message, requestId, moduleId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to install module', req.path, requestId));
    }
  }

  // DELETE /v1/modules/:id — deactivate a module for the workspace (idempotent).
  async uninstallModule(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
    const moduleId = String(req.params.id);
    try {
      const uninstalled = await this.configs.uninstall(workspaceId, moduleId);
      res.status(200).json(ApiResponse.success({ uninstalled, moduleId }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to uninstall module', { error: error.message, requestId, moduleId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to uninstall module', req.path, requestId));
    }
  }

  // POST /v1/modules/:id/request  { op: 'install' | 'uninstall' }  — AGENT-CAPABILITY-GAP-AUDIT Phase 4.
  // Agent-callable (member floor); AGENT-ONLY inside. A module change is release-class → it HOLDS a
  // module.manage approval an owner approves; ActionApprovalService's executor then applies it via the
  // SAME applyModuleInstall the owner route uses. Install is entitlement-checked HERE so a not-entitled
  // module never raises a card. Humans keep the owner-gated /modules/:id/install + DELETE routes.
  async requestModuleChange(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!req.principal || !workspaceId) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
    if (req.principal.type !== 'agent') {
      res.status(403).json(ApiResponse.forbiddenProblem('module changes by a human go through the owner-gated /modules routes; this path is for agent requests', req.path, requestId)); return;
    }
    const moduleId = String(req.params.id);
    const op = req.body?.op === 'uninstall' ? 'uninstall' : req.body?.op === 'install' ? 'install' : '';
    if (!op) { res.status(400).json(ApiResponse.problemDetails('invalid-op', 'Bad Request', 400, '`op` must be install | uninstall', req.path)); return; }
    const module = MODULE_REGISTRY.find((m) => m.id === moduleId);
    if (!module) { res.status(404).json(ApiResponse.notFoundProblem('module', moduleId, req.path, requestId)); return; }
    try {
      if (op === 'install') {
        const { entitlements } = await this.entitlements.getEntitlements(workspaceId);
        const flags = await this.flags.getFlags(workspaceId);
        const state = resolveModuleState(module, entitlements.features as unknown as Record<string, unknown>, edition(), flags);
        if (state !== 'on') { res.status(403).json(ApiResponse.forbiddenProblem(`${module.name} isn’t available for this workspace`, req.path, requestId)); return; }
      }
      const riskCategory = riskCategoryForActionKind('module.manage')!; // 'release'
      const summary = `${op === 'install' ? 'Install' : 'Uninstall'} the ${module.name} module`;
      const action: TypedAction = { kind: 'module.manage', input: { op, moduleId }, summary };
      const record = await new ActionApprovalRepository(this.db).create({
        workspaceId, requesterId: req.principal.id, action, riskCategory, gateLevel: 'approval',
        evidence: { summary }, expiresAt: approvalExpiry(),
      });
      res.status(202).json(ApiResponse.success({ status: 'held', approvalId: record.id, riskCategory }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to request module change', { error: error.message, requestId, moduleId, op });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to request module change', req.path, requestId));
    }
  }
}
