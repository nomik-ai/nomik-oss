// 🟢 APPLICATION LAYER - WS11 §4 audit log emit funnel.
//
// One entry point for every controller that needs to record a consequential
// action: `auditLogService.emit({ workspaceId, principalId, primitive, ctx,
// outcome })`. Wraps the insert in the workspace's RLS context so cross-tenant
// writes are blocked by WITH CHECK, and SWALLOWS errors — an audit-write
// failure must never break the primary operation (the user's `member.add`
// shouldn't 500 because the ledger DB hiccupped). Errors are logged loudly.

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import { PostgresAuditLogRepository } from './PostgresAuditLogRepository';
import type { AuditLogRepository } from './AuditLogRepository';
import { PostgresPrincipalDisplayRepository, type PrincipalDisplay } from '../../infrastructure/repositories/PostgresPrincipalDisplayRepository';
import type { AuditEmitInput, AuditEntry, AuditListQuery } from './types';

export class AuditLogService {
  readonly repo: AuditLogRepository;
  private readonly principalDisplay: PostgresPrincipalDisplayRepository;

  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {
    this.repo = new PostgresAuditLogRepository(db);
    this.principalDisplay = new PostgresPrincipalDisplayRepository(db);
  }

  /** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — resolve principal UUIDs that
   *  appear in an audit page (the row actor + ctx.acting/bound_principal_id) → display names, so the
   *  decision ledger renders "on behalf of Alice Martin · using Alice's Gmail" not raw UUIDs. Via the
   *  SECURITY DEFINER projection (mig 184); degrades to {} if unmigrated. Returns id → {displayName, kind}. */
  async resolvePrincipalNames(ids: string[]): Promise<Record<string, PrincipalDisplay>> {
    return Object.fromEntries(await this.principalDisplay.resolve(ids));
  }

  // Best-effort emit. Returns the entry on success, null on swallowed failure.
  // The caller does not branch on the return value — this is fire-and-forget
  // semantics for the controllers; the return shape exists for the test path.
  async emit(input: AuditEmitInput): Promise<AuditEntry | null> {
    try {
      return await this.db.runInWorkspace({ workspaceId: input.workspaceId }, () =>
        this.repo.insert(input)
      );
    } catch (e: any) {
      this.logger.error?.('audit.emit failed (swallowed)', {
        error: e?.message,
        workspaceId: input.workspaceId,
        primitive: input.primitive,
        outcome: input.outcome ?? 'ok',
      });
      return null;
    }
  }

  // Read paths used by AuditController. The caller arrives with the workspace
  // RLS context already bound by workspaceContext middleware, so we don't
  // re-wrap here.
  async list(workspaceId: string, opts: AuditListQuery = {}): Promise<AuditEntry[]> {
    return this.repo.list(workspaceId, opts);
  }

  async getById(workspaceId: string, id: string): Promise<AuditEntry | null> {
    return this.repo.getById(workspaceId, id);
  }
}
