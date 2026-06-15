// 🔴 PRESENTATION LAYER — oracle_quota HTTP surface.
//
// GET /v1/workspaces/:id/oracle-quota → { periodStart, periodEnd, tokensUsed,
//                                          softCap, hardCap, status }
//
// Read-only from the public API. The only writer today is the DB trigger
// (row seed on workspace-create); the planned cost-subscriber / plan-tier-sync
// / reset-cron write paths were never built.
//
// The runtime-api's WorkspaceGateReader reads workspace.oracle_quota directly
// (via the @nomik/platform DB connection) to gate new Oracle sessions.

import type { Response } from 'express';
import { ApiResponse, IDENTITY_ERROR_CODES, type AuthzRequest } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';
import type { OracleQuotaRepository } from './OracleQuotaRepository';
import type { OracleQuotaResponse } from './types';

export class OracleQuotaController {
  constructor(private readonly repo: OracleQuotaRepository) {}

  // Class A: agent-callable read. Nomik checks its own quota; humans see the
  // workspace's quota state via the console. See IDENTITY-UNIFICATION.md §3.1.
  async get(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId, IDENTITY_ERROR_CODES.AUTH_REQUIRED));
      return;
    }
    const row = await this.repo.findCurrent();
    if (!row) {
      // The seed trigger guarantees a row for every workspace; missing →
      // RLS context didn't bind, or a workspace was created before migration
      // 103 and the backfill missed (shouldn't happen but fail loud).
      res.status(404).json(ApiResponse.problemDetails(
        'oracle-quota-missing',
        'Not Found',
        404,
        'no oracle_quota row for the current workspace context',
        req.path,
        { requestId },
      ));
      return;
    }
    const body: OracleQuotaResponse = {
      periodStart: row.periodStart.toISOString(),
      periodEnd: row.periodEnd.toISOString(),
      tokensUsed: row.tokensUsed,
      softCap: row.softCap,
      hardCap: row.hardCap,
      status: row.status,
    };
    res.status(200).json(ApiResponse.success(body, requestId));
  }
}
