// 🔴 PRESENTATION LAYER - WS3 step 2: GET /api/usage rollup.
//
// The contract WS9 reads for display-only spend visibility (D2: seats + BYO-key,
// no metering). Returns workspace totals + an optional per-group row set
// (agent / model / day). RLS scopes everything to the request's workspace via
// workspaceContext middleware — the controller never carries a workspace id
// from the query string.
//
// Member gate: any member can read their workspace's usage (the spend is a
// workspace fact, not an admin secret). Caps editing is a SEPARATE Step 4
// surface; this controller is read-only.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import type { CostLedgerRepository } from '../domain/CostLedgerRepository';
import type { CapService } from '../application/CapService';
import type { CostStreamHub } from '../application/CostStreamHub';

const VALID_GROUP_BY = new Set(['agent', 'model', 'day']);
// The rollup read adds `goal` (cost-by-goal over time — cost_rollup carries goal_id).
const VALID_ROLLUP_GROUP_BY = new Set(['agent', 'model', 'day', 'goal']);

// SSE heartbeat — a comment frame every 25s keeps proxies/load-balancers from
// reaping an idle stream (a quiet workspace can go minutes between turns).
const SSE_HEARTBEAT_MS = 25_000;

export class CostController {
  constructor(
    private readonly repo: CostLedgerRepository,
    private readonly caps: CapService,
    private readonly stream: CostStreamHub,
    private readonly logger: Logger
  ) {}

  // GET /api/usage?from=ISO&to=ISO&groupBy=agent|model|day
  // Returns { totals, rows[] }; rows is [] when no groupBy is requested.
  async getUsage(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    try {
      const q = (req.query ?? {}) as Record<string, string | undefined>;

      // Time bounds — both optional. Reject malformed inputs explicitly rather
      // than silently dropping the filter (a UI passing a bad date would
      // otherwise see "all-time" totals and be misled).
      const from = parseDate(q.from);
      const to = parseDate(q.to);
      if (q.from !== undefined && from === 'invalid') {
        res.status(422).json(ApiResponse.validationProblem(
          'Invalid `from` date',
          req.path,
          [{ field: 'from', message: 'from must be an ISO datetime', code: 'INVALID_VALUE', value: q.from }],
          requestId
        ));
        return;
      }
      if (q.to !== undefined && to === 'invalid') {
        res.status(422).json(ApiResponse.validationProblem(
          'Invalid `to` date',
          req.path,
          [{ field: 'to', message: 'to must be an ISO datetime', code: 'INVALID_VALUE', value: q.to }],
          requestId
        ));
        return;
      }

      // groupBy — closed enum. (Squad is deferred per Q-WS3-5; an unknown value
      // is a 422 rather than a silent no-rows.)
      const groupBy = q.groupBy;
      if (groupBy !== undefined && !VALID_GROUP_BY.has(groupBy)) {
        res.status(422).json(ApiResponse.validationProblem(
          'Invalid `groupBy`',
          req.path,
          [{ field: 'groupBy', message: `groupBy must be one of: ${[...VALID_GROUP_BY].join(', ')}`, code: 'INVALID_VALUE', value: groupBy }],
          requestId
        ));
        return;
      }

      const rollup = await this.repo.getUsageRollup(workspaceId, {
        from: from === 'invalid' ? null : from,
        to: to === 'invalid' ? null : to,
        groupBy: (groupBy as 'agent' | 'model' | 'day' | undefined) ?? null
      });
      res.status(200).json(ApiResponse.success({ usage: rollup }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to read usage rollup', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read usage', req.path, requestId));
    }
  }

  // GET /api/usage/rollup?from=ISO&to=ISO&groupBy=agent|model|day|goal — the FAST dashboard read off
  // the pre-aggregated cost_rollup (same { totals, rows } shape as getUsage; adds the `goal` group).
  async getRollupSummary(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    try {
      const q = (req.query ?? {}) as Record<string, string | undefined>;
      const from = parseDate(q.from);
      const to = parseDate(q.to);
      if (q.from !== undefined && from === 'invalid') {
        res.status(422).json(ApiResponse.validationProblem('Invalid `from` date', req.path, [{ field: 'from', message: 'from must be an ISO datetime', code: 'INVALID_VALUE', value: q.from }], requestId));
        return;
      }
      if (q.to !== undefined && to === 'invalid') {
        res.status(422).json(ApiResponse.validationProblem('Invalid `to` date', req.path, [{ field: 'to', message: 'to must be an ISO datetime', code: 'INVALID_VALUE', value: q.to }], requestId));
        return;
      }
      const groupBy = q.groupBy;
      if (groupBy !== undefined && !VALID_ROLLUP_GROUP_BY.has(groupBy)) {
        res.status(422).json(ApiResponse.validationProblem('Invalid `groupBy`', req.path, [{ field: 'groupBy', message: `groupBy must be one of: ${[...VALID_ROLLUP_GROUP_BY].join(', ')}`, code: 'INVALID_VALUE', value: groupBy }], requestId));
        return;
      }
      const rollup = await this.repo.getRollup(workspaceId, {
        from: from === 'invalid' ? null : from,
        to: to === 'invalid' ? null : to,
        groupBy: (groupBy as 'agent' | 'model' | 'day' | 'goal' | undefined) ?? null,
      });
      res.status(200).json(ApiResponse.success({ usage: rollup }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to read cost rollup', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read cost rollup', req.path, requestId));
    }
  }

  // GET /api/usage/caps — the quota/cap gauges (next-UX f16): every enabled cap window
  // classified ok|soft|hard with its rolling spend. Read-only snapshot off CapService —
  // the exact thresholds the enforcement path applies, so the gauge can never disagree
  // with the gate.
  async getCaps(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    try {
      const caps = await this.caps.snapshot(workspaceId);
      res.status(200).json(ApiResponse.success({ caps }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to read cost caps', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read cost caps', req.path, requestId));
    }
  }

  // GET /api/usage/stream — live cost push (next-UX f16, SSE). Each billed turn and
  // every cap evaluation in this workspace streams as it lands (CostConsumer →
  // CostStreamHub → here); the dashboard renders the tick and refreshes its rollup
  // instantly instead of waiting out a poll interval. Member-gated like every other
  // usage read; the subscription is workspace-bound by the resolved req.ctx.
  getStream(req: AuthzRequest, res: Response): void {
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, uuidv4()));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Disable nginx-style response buffering — SSE must flush per frame.
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    const unsubscribe = this.stream.subscribe(workspaceId, (evt) => {
      res.write(`event: ${evt.kind}\ndata: ${JSON.stringify(evt)}\n\n`);
    });
    const heartbeat = setInterval(() => res.write(': hb\n\n'), SSE_HEARTBEAT_MS);

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  }
}

function parseDate(s: string | undefined): Date | null | 'invalid' {
  if (s === undefined) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? 'invalid' : d;
}
