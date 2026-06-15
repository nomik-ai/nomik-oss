// 🟢 APPLICATION LAYER - WS3 step 4: CapService.
//
// After each cost_event insert, the CostModule asks CapService to evaluate
// the per-workspace caps. The service:
//   1. Reads all enabled caps for the workspace (from listCaps).
//   2. For each {window_kind, limit_usd, soft_pct}, computes the rolling sum
//      via repo.sumWindow.
//   3. Classifies the strictest state across all windows: 'ok' < 'soft' < 'hard'.
//   4. Returns the worst CapState the consumer uses to:
//      - persist on the just-inserted row's cap_state column (audit + UI),
//      - emit a `cost.cap.soft` / `cost.cap.hard` envelope (consumed by WS8
//        notifications + the runtime-api subscriber that drives
//        NatsAgentMessagingGateway.pauseWorkspaceAgents).
//
// Per locked decision §216 — "grace + block-next": no mid-turn kill; the
// in-flight turn finishes, the NEXT turn is refused via the broadcast control
// message. §217 prescribes a Redis-cached rollup for the pre-turn check; v1
// here just reads the ledger directly (the rollup is the same SQL the API
// uses), Redis caching is a Step 4b optimization.

import type { Logger } from 'winston';
import { CostCapSoftSchema, CostCapHardSchema, subjectFor, type CostCapSoft, type CostCapHard } from '@nomik/platform/events';
import type { CostLedgerRepository } from '../domain/CostLedgerRepository';
import type { CapState, CapWindow, WorkspaceCostCap } from '../domain/types';

const SEVERITY: Record<CapState, number> = { ok: 0, soft: 1, hard: 2 };

/** One window's classified spend — the row shape GET /api/usage/caps serves and
 *  the dashboard's gauges render. `softPct` rides along so the gauge can draw
 *  its warning notch without a second read. */
export interface CapWindowSnapshot {
  window: CapWindow;
  state: CapState;
  actualUsd: number;
  limitUsd: number;
  softPct: number;
  percentage: number;
}

export interface CapEvaluation {
  state: CapState;             // worst across all windows
  perWindow: CapWindowSnapshot[];
  // Envelopes ready to publish on cost.cap.soft.<wsId> / cost.cap.hard.<wsId>.
  // The consumer chooses transport (the JetStream client lives in the wiring
  // layer; this module stays transport-free for testability).
  emit: Array<{ subject: string; envelope: CostCapSoft | CostCapHard }>;
}

export class CapService {
  constructor(
    private readonly repo: CostLedgerRepository,
    private readonly logger: Logger
  ) {}

  /** Read-only classification of every enabled cap at this moment — the shared
   *  core evaluate() builds envelopes on, and the whole of GET /api/usage/caps
   *  (next-UX f16 gauges). No side effects, no envelopes. */
  async snapshot(workspaceId: string): Promise<CapWindowSnapshot[]> {
    const caps: WorkspaceCostCap[] = await this.repo.listCaps(workspaceId);
    const out: CapWindowSnapshot[] = [];
    for (const cap of caps) {
      const actualUsd = await this.repo.sumWindow(workspaceId, cap.window);
      const percentage = (actualUsd / cap.limitUsd) * 100;
      const state: CapState =
        actualUsd >= cap.limitUsd ? 'hard' :
        percentage >= cap.softPct ? 'soft' :
        'ok';
      out.push({ window: cap.window, state, actualUsd, limitUsd: cap.limitUsd, softPct: cap.softPct, percentage });
    }
    return out;
  }

  // Evaluate all caps for the workspace at this moment. `triggerAgentId` is the
  // agent whose turn caused the evaluation — surfaced in the envelope's `actor`.
  async evaluate(workspaceId: string, triggerAgentId: string): Promise<CapEvaluation> {
    const perWindow = await this.snapshot(workspaceId);
    if (perWindow.length === 0) {
      return { state: 'ok', perWindow: [], emit: [] };
    }

    const emit: CapEvaluation['emit'] = [];
    let worst: CapState = 'ok';
    for (const w of perWindow) {
      if (SEVERITY[w.state] > SEVERITY[worst]) worst = w.state;
      if (w.state === 'soft' || w.state === 'hard') {
        const envelope = buildCapEnvelope(workspaceId, triggerAgentId, w, w.state);
        emit.push({ subject: subjectFor({ type: envelope.type, workspaceId }), envelope });
      }
    }

    if (worst !== 'ok') {
      this.logger.warn?.('cap evaluation crossed threshold', { workspaceId, worst, perWindow });
    }
    return { state: worst, perWindow, emit };
  }
}

function buildCapEnvelope(
  workspaceId: string,
  agentId: string,
  { window: capWindow, limitUsd, actualUsd, percentage }: CapWindowSnapshot,
  state: 'soft' | 'hard'
): CostCapSoft | CostCapHard {
  const base = {
    workspaceId,
    actor: { type: 'agent' as const, id: agentId },
    emittedAt: new Date().toISOString()
  };
  if (state === 'soft') {
    // CostCapSoftSchema enforces: class='threshold', needs_judgment=false.
    const env: CostCapSoft = {
      ...base,
      type: 'cost.cap.soft',
      class: 'threshold',
      needs_judgment: false,
      priority: 'normal',
      payload: {
        scope: 'workspace',
        scopeId: workspaceId,
        window: capWindow,
        limitUsd,
        actualUsd,
        percentage
      }
    };
    return CostCapSoftSchema.parse(env); // own-shape validation — surfaces drift early
  }
  const env: CostCapHard = {
    ...base,
    type: 'cost.cap.hard',
    class: 'threshold',
    needs_judgment: true,
    priority: 'high',
    payload: {
      scope: 'workspace',
      scopeId: workspaceId,
      window: capWindow,
      limitUsd,
      actualUsd
    }
  };
  return CostCapHardSchema.parse(env);
}
