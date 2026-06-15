// 🔴 PRESENTATION LAYER - WS9 PlansController.
//
// One responsibility: the public catalog (billing.plan). Auth-required at the
// route layer so unauthenticated callers don't enumerate pricing.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import type { BillingRepository } from '../../domain/repositories/BillingRepository';

export class PlansController {
  constructor(
    private readonly billing: BillingRepository,
    private readonly logger: Logger
  ) {}

  // GET /v1/billing/plans
  async listPlans(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const plans = await this.billing.listPlans();
      res.status(200).json(ApiResponse.success({ plans }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to list plans', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list plans', req.path, requestId));
    }
  }
}
