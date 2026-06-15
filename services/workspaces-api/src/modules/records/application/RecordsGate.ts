// 🔵 APPLICATION LAYER — B1 Records Plane: the write gate (RECORDS-PLANE-SPEC §8, data-risk model).
//
// Records are DATA, not money movement (operator decision 2026-06-06) — so a record write is
// `data` risk, routed through the canonical PEP `evaluateGate`:
//   • a human is self-authorizing → allow (no audit row).
//   • an agent → `review`: execute now AND leave a revocable `workspace_audit_log` row, unless
//     the workspace's data-autonomy dial is `auto` (→ free, no audit).
// `data` never escalates to hold/deny, so there is no agent-held records path in v1; a hold (only
// reachable if the gate policy changes) is surfaced as an honest rejection rather than silently
// executing. Reads are free and are not gated here. Money MOVEMENT stays gated at the
// connector-payment layer (already mandate-gated) — a record write never spends.

import { evaluateGate } from '@nomik/platform';
import type { AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import type { PostgresAutonomyRepository } from '../../../infrastructure/repositories/PostgresAutonomyRepository';
import type { AuditLogService } from '../../audit/AuditLogService';
import type { AuditIntent } from '../domain/types';

type Principal = NonNullable<AuthzRequest['principal']>;

export class RecordsGateDenied extends Error {
  constructor(message: string) { super(message); this.name = 'RecordsGateDenied'; }
}

export class RecordsGate {
  constructor(
    private readonly autonomy: PostgresAutonomyRepository,
    private readonly audit: AuditLogService | undefined,
    private readonly logger: Logger,
  ) {}

  /** Decide a records write. Returns whether the executed write must be audited (review).
   *  Throws RecordsGateDenied on deny/hold. */
  async guardWrite(principal: Principal, workspaceId: string, summary: string): Promise<{ review: boolean }> {
    if (principal.type === 'human') return { review: false }; // self-authorizing (evaluateGate agrees)
    const { posture } = await this.autonomy.get(workspaceId);
    const decision = evaluateGate({
      principal,
      action: { kind: 'records.action', summary },
      riskCategory: 'data',
      ctx: { workspaceId, autonomy: posture },
    });
    // deny → a live rejection (e.g. a human-only escalation): surfaced as 403 now.
    if (decision.effect === 'deny') throw new RecordsGateDenied(decision.reason ?? 'records write denied');
    // hold → only reachable if the policy escalates records past `data` (it doesn't in v1); the
    // approval carry-out path for records isn't built yet, so reject honestly rather than execute.
    if (decision.effect === 'hold') {
      throw new RecordsGateDenied('this records write requires human approval, which is not yet available to agents');
    }
    return { review: decision.effect === 'review' };
  }

  /** A durable audit intent for a reviewed write, committed INSIDE the write transaction (F4 — no
   *  fire-and-forget gap). principalId is the agent's (a human is never reviewed). Used by create/update;
   *  link/comment/revoke still use the best-effort auditWrite below. */
  auditIntent(principal: Principal, primitive: string, ctx: Record<string, unknown>): AuditIntent {
    return { primitive, principalId: principal.type === 'agent' ? principal.id : null, ctx };
  }

  /** Best-effort audit of a reviewed write (fire-and-forget; AuditLogService.emit swallows its
   *  own errors so a ledger hiccup never breaks the write). */
  async auditWrite(principal: Principal, workspaceId: string, primitive: string, ctx: Record<string, unknown>): Promise<void> {
    if (!this.audit) return;
    const principalId = principal.type === 'agent' ? principal.id : null;
    await this.audit.emit({ workspaceId, principalId, primitive, ctx, outcome: 'ok' });
  }
}
