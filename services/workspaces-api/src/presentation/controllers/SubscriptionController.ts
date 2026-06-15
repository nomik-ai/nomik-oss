// 🔴 PRESENTATION LAYER - WS9 SubscriptionController.
//
// Read-side per-workspace endpoints: subscription summary, entitlements
// (cross-service authority), and usage snapshot (display-only per D2).
// Admin+ gated at the route layer (admin admits owner too).

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import type { BillingRepository } from '../../domain/repositories/BillingRepository';
import { EntitlementService } from '@application/services/EntitlementService';
import { UsageReader } from '@infrastructure/billing/UsageReader';

export class SubscriptionController {
  constructor(
    private readonly billing: BillingRepository,
    private readonly entitlements: EntitlementService,
    private readonly usage: UsageReader,
    private readonly logger: Logger
  ) {}

  // GET /v1/workspaces/:id/billing/subscription
  async getSubscription(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const { subscription, plan, entitlements } =
        await this.entitlements.getSubscriptionWithEntitlements(workspaceId);
      res.status(200).json(
        ApiResponse.success(
          {
            subscription: {
              status: subscription.status,
              planId: subscription.planId,
              periodEnd: subscription.currentPeriodEnd,
              cancelAt: subscription.cancelAt,
            },
            plan: { id: plan.id, name: plan.name, amountCents: plan.amountCents, interval: plan.interval },
            entitlements,
          },
          requestId
        )
      );
    } catch (error: any) {
      this.logger.error('Failed to get subscription', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get subscription', req.path, requestId));
    }
  }

  // GET /v1/workspaces/:id/billing/entitlements — the cross-service authority
  // (consumed by agents-api / workspaces-api at create chokepoints per spec §7).
  async getEntitlements(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const resolved = await this.entitlements.getEntitlements(workspaceId);
      res.status(200).json(ApiResponse.success(resolved, requestId));
    } catch (error: any) {
      this.logger.error('Failed to get entitlements', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get entitlements', req.path, requestId));
    }
  }

  // GET /v1/workspaces/:id/billing/usage — DISPLAY-ONLY per D2 (never billed).
  // Reader returns `{source:'unavailable', costUsd:0, ...}` when WS3 is unset
  // or unreachable so the billing page never breaks.
  async getUsage(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const period = typeof req.query?.period === 'string' ? req.query.period : undefined;
      const snapshot = await this.usage.getUsage(workspaceId, period);
      res.status(200).json(ApiResponse.success(snapshot, requestId));
    } catch (error: any) {
      this.logger.error('Failed to get usage', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get usage', req.path, requestId));
    }
  }

  // Used by `billing` repo's reads + writes (since they're under FORCEd RLS).
  // Keeping a parameterless suppressed signature so the controller doesn't need
  // direct DB access — callers go through the repo + EntitlementService.
}
