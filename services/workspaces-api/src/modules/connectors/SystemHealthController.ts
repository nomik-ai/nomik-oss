// 🔴 PRESENTATION — Phase E C9: per-workspace trigger-system health.
//
// Operator-facing endpoint at:
//   GET /v1/workspaces/:workspaceId/connectors/system-health
//
// Answers "is the trigger system actually working for my workspace?"
// without making the operator parse audit rows. Returns three layers of
// state mapped onto a single problem-document-shaped response:
//
//   1. pool: is the workspace's EventsBusPool entry live? When the pool's
//      bus map has no entry the receiver writes `publish_failed` audit
//      rows + the runner / broker can't pull — degraded mode.
//   2. stream: CONNECTOR_EVENTS state inside the workspace's account (msg
//      count, byte size, first/last seq) — the inbound-webhook durability
//      buffer. Empty stream is normal at boot; a growing num_pending is
//      a runner slow-pull symptom.
//   3. consumer: automation-runner durable consumer state on
//      CONNECTOR_EVENTS — num_pending (unread), num_ack_pending (in-
//      flight), num_redelivered (handler errors / restarts).
//
// Tolerant: when JetStream isn't available OR the consumer hasn't been
// created yet, returns degraded shape with reason strings rather than
// 5xx-ing. The Triggers tab can render either case as a coloured chip.

import type { Response } from 'express';
import type { Logger } from 'winston';
import { ApiResponse, IDENTITY_ERROR_CODES, type AuthzRequest } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';
import type { EventsBusPool } from './EventsBusPool';
import { EVENTS_STREAM } from './webhooks/events-stream';

const DEFAULT_DURABLE = 'automation-runner';

export interface SystemHealthControllerDeps {
  pool?: EventsBusPool;
  logger: Logger;
}

export class SystemHealthController {
  constructor(private readonly deps: SystemHealthControllerDeps) {}

  /** GET /v1/workspaces/:workspaceId/connectors/system-health
   *  Class A — agent-callable diagnostics read. */
  async getHealth(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId, IDENTITY_ERROR_CODES.AUTH_REQUIRED));
      return;
    }
    const workspaceId = req.ctx.workspaceId;

    const pool = this.deps.pool;
    if (!pool) {
      // No pool wired (dev mode without NATS_OPERATOR_SEED). Surface
      // distinct from "not attached" so the operator can tell.
      res.status(200).json(ApiResponse.success({
        pool: { attached: false, reason: 'NATS_OPERATOR_SEED not configured on this deployment' },
        stream: null,
        consumer: null,
      }, requestId));
      return;
    }

    const bus = await pool.getBus(workspaceId);
    if (!bus) {
      // Pool is alive but this workspace isn't in it (hot-add missed,
      // account never minted, or workspace just archived).
      res.status(200).json(ApiResponse.success({
        pool: { attached: false, reason: 'workspace not attached to pool (no NATS account or post-erase)' },
        stream: null,
        consumer: null,
      }, requestId));
      return;
    }

    // Probe stream + consumer state inside the workspace's NATS account.
    // Both calls are scoped to the bus's account-authed conn.
    let stream: unknown = null;
    let streamErr: string | undefined;
    let consumer: unknown = null;
    let consumerErr: string | undefined;
    try {
      const jsm = await bus.nc.jetstreamManager();
      try {
        const info = await jsm.streams.info(EVENTS_STREAM);
        stream = {
          name: info.config.name,
          messages: info.state.messages,
          bytes: info.state.bytes,
          first_seq: info.state.first_seq,
          last_seq: info.state.last_seq,
        };
      } catch (e: unknown) {
        streamErr = (e instanceof Error ? e.message : String(e));
      }
      try {
        const cinfo = await jsm.consumers.info(EVENTS_STREAM, DEFAULT_DURABLE);
        consumer = {
          durable: cinfo.name,
          num_pending: cinfo.num_pending,
          num_ack_pending: cinfo.num_ack_pending,
          num_redelivered: cinfo.num_redelivered,
        };
      } catch (e: unknown) {
        consumerErr = (e instanceof Error ? e.message : String(e));
      }
    } catch (e: unknown) {
      // jetstreamManager() failed — broker has -js off or auth issue.
      this.deps.logger.warn?.('system-health: jsm probe failed', {
        workspaceId,
        error: (e instanceof Error ? e.message : String(e)),
      });
    }

    res.status(200).json(ApiResponse.success({
      pool: { attached: true, stream_ok: stream !== null },
      stream: stream ?? { error: streamErr ?? 'unavailable' },
      consumer: consumer ?? { error: consumerErr ?? 'not-created-yet' },
    }, requestId));
  }
}
