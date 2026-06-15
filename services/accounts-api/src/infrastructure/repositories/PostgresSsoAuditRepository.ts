// 🟡 INFRASTRUCTURE LAYER — auth.sso_audit_log writer.

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type {
  SsoAuditRepository,
  SsoAuditRecord,
} from '@domain/repositories/SsoAuditRepository';

export class PostgresSsoAuditRepository implements SsoAuditRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
  ) {}

  async append(record: SsoAuditRecord): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO auth.sso_audit_log (user_id, provider, kind, ip_address, user_agent, detail)
         VALUES ($1, $2, $3, $4::inet, $5, $6::jsonb)`,
        [
          record.userId,
          record.provider,
          record.kind,
          record.ipAddress ?? null,
          record.userAgent ?? null,
          JSON.stringify(record.detail ?? {}),
        ],
      );
    } catch (err: any) {
      // Audit failure must NEVER break the user flow. Log + swallow.
      // (The structured `sso.callback.success` / `sso.callback.error` log
      // entries the controller already emits cover the same data even if
      // the row write fails.)
      this.logger.warn('sso_audit_log insert failed', {
        kind: record.kind,
        provider: record.provider,
        error: err?.message,
      });
    }
  }
}
