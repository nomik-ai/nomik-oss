// 🔵 APPLICATION LAYER — Agenda surface A3: the write gate (AGENDA-SURFACE.md §4).
//
// Unlike records (DATA risk, never holds), agenda writes can be OUTBOUND: creating/moving a real
// provider calendar event EMAILS attendees, so it's governed like a connector outbound action.
//   • native block (no provider, workspace-local) → `data` risk: human free · agent review/free.
//   • provider write, NO external attendees      → `outbound`: agent auto → free, else HOLD.
//   • provider write, WITH external attendees    → `outbound`, ESCALATED: never silently auto-fires
//     (even under autonomy=auto it HOLDS for intent-preview) — it touches other people's calendars.
// Composes the canonical PEP `evaluateGate` (no new gate machinery). Reads are free, not gated here.

import { evaluateGate } from '@nomik/platform'
import type { AuthzRequest } from '@nomik/platform'
import type { Logger } from 'winston'
import type { PostgresAutonomyRepository } from '../../../infrastructure/repositories/PostgresAutonomyRepository'
import type { AuditLogService } from '../../audit/AuditLogService'

type Principal = NonNullable<AuthzRequest['principal']>

export type AgendaWriteTarget = 'native' | 'provider'
export interface AgendaGuard {
  /** 'allow' → execute now · 'review' → execute now + leave a revocable audit row · 'hold' → needs approval. */
  effect: 'allow' | 'review' | 'hold'
}

export class AgendaGateDenied extends Error {
  constructor(message: string) { super(message); this.name = 'AgendaGateDenied' }
}

export class AgendaGate {
  constructor(
    private readonly autonomy: PostgresAutonomyRepository,
    private readonly audit: AuditLogService | undefined,
    private readonly logger: Logger,
  ) {}

  /**
   * Decide an agenda write. `target` = native block vs a real provider event; `externalAttendees`
   * = the provider event invites people outside the workspace. Throws AgendaGateDenied on deny.
   */
  async guardWrite(
    principal: Principal,
    workspaceId: string,
    opts: { target: AgendaWriteTarget; externalAttendees?: boolean; summary: string },
  ): Promise<AgendaGuard> {
    if (principal.type === 'human') return { effect: 'allow' } // self-authorizing
    const { posture } = await this.autonomy.get(workspaceId)
    const riskCategory = opts.target === 'native' ? 'data' : 'outbound'
    const decision = evaluateGate({
      principal,
      action: { kind: 'adhoc', summary: opts.summary },
      riskCategory,
      ctx: { workspaceId, autonomy: posture },
    })
    if (decision.effect === 'deny') throw new AgendaGateDenied(decision.reason ?? 'agenda write denied')

    // Escalation: a provider write that emails EXTERNAL attendees must never silently auto-fire —
    // even if the workspace relaxed `outbound` to auto, force an intent-preview/approval hold (§4).
    if (opts.target === 'provider' && opts.externalAttendees && principal.type === 'agent' && decision.effect === 'allow') {
      return { effect: 'hold' }
    }
    if (decision.effect === 'hold') return { effect: 'hold' }
    return { effect: decision.effect === 'review' ? 'review' : 'allow' }
  }

  /** Best-effort audit of a reviewed/executed write (fire-and-forget; AuditLogService swallows errors). */
  async auditWrite(principal: Principal, workspaceId: string, primitive: string, ctx: Record<string, unknown>): Promise<void> {
    if (!this.audit) return
    const principalId = principal.type === 'agent' ? principal.id : null
    await this.audit.emit({ workspaceId, principalId, primitive, ctx, outcome: 'ok' })
  }
}
